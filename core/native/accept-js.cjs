'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isProxy } = require('node:util').types;

const MAX_VALUE_BYTES = 4096;
const jsonStringify = JSON.stringify;
const byteLength = Buffer.byteLength;
const write = fs.writeSync;
const { create, getOwnPropertyDescriptor, getPrototypeOf, hasOwn, setPrototypeOf } = Object;
const { apply, ownKeys } = Reflect;
const isArray = Array.isArray;
const isFiniteNumber = Number.isFinite;
const objectPrototype = Object.prototype;
const invalidValue = Symbol('invalid JSON value');
const oversizedValue = Symbol('oversized JSON value');

const reasons = Object.freeze({
  load: '无法加载候选模块',
  export: '指定的导出不是函数',
  thrown: '候选函数执行时抛出异常',
  invalid: '返回值不是 JSON 数据',
  oversized: '返回值超过大小上限',
});

function cloneJson(value) {
  // Inspect data descriptors without invoking getters or toJSON. Null prototypes prevent
  // candidate changes to built-in prototypes from affecting the sanitized copy's serialization.
  let remaining = MAX_VALUE_BYTES;
  function copy(item, depth) {
    if (--remaining < 0 || depth > 40) throw oversizedValue;
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && isFiniteNumber(item))) return item;
    if (typeof item === 'string') {
      remaining -= byteLength(item);
      if (remaining < 0) throw oversizedValue;
      return item;
    }
    if (typeof item !== 'object' || isProxy(item)) throw invalidValue;
    const keys = ownKeys(item);
    if (keys.length > remaining) throw oversizedValue;
    if (isArray(item)) {
      const length = getOwnPropertyDescriptor(item, 'length').value;
      if (length > remaining) throw oversizedValue;
      if (keys.length !== length + 1) throw invalidValue;
      const result = setPrototypeOf([], null);
      for (let index = 0; index < length; index++) {
        const field = getOwnPropertyDescriptor(item, index);
        if (!field?.enumerable || !hasOwn(field, 'value')) throw invalidValue;
        result[index] = copy(field.value, depth + 1);
      }
      return result;
    }
    const prototype = getPrototypeOf(item);
    if (prototype !== objectPrototype && prototype !== null) throw invalidValue;
    const result = create(null);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (typeof key !== 'string') throw invalidValue;
      remaining -= byteLength(key);
      if (remaining < 0) throw oversizedValue;
      const field = getOwnPropertyDescriptor(item, key);
      if (!field?.enumerable || !hasOwn(field, 'value')) throw invalidValue;
      result[key] = copy(field.value, depth + 1);
    }
    return result;
  }
  return copy(value, 0);
}

async function runCase({ entry, exportName, args }) {
  let module;
  try { module = await import(pathToFileURL(entry).href); }
  catch { return { reason: 'load' }; }

  let callable;
  try {
    const commonJs = hasOwn(require.cache, entry);
    const exports = commonJs ? module.default : module;
    if (commonJs && exportName === 'default' && typeof exports === 'function') callable = exports;
    else if (exports != null && hasOwn(exports, exportName)) callable = exports[exportName];
  } catch { return { reason: 'export' }; }
  if (typeof callable !== 'function') return { reason: 'export' };

  let value;
  try { value = await apply(callable, undefined, args); }
  catch { return { reason: 'thrown' }; }
  try {
    const json = jsonStringify(cloneJson(value));
    if (byteLength(json) > MAX_VALUE_BYTES) return { reason: 'oversized' };
    return { json };
  } catch (err) { return { reason: err === oversizedValue ? 'oversized' : 'invalid' }; }
}

async function report() {
  const { entry, exportName, inputs } = JSON.parse(fs.readFileSync(path.join(__dirname, 'accept-files.json'), 'utf8'));
  if (typeof entry !== 'string' || !/\.(?:js|cjs|mjs)$/i.test(entry) || typeof exportName !== 'string' || !exportName ||
      !isArray(inputs) || inputs.length !== 1 || !isArray(inputs[0])) {
    throw new Error('Invalid acceptance manifest');
  }
  const absoluteEntry = path.resolve(entry);
  const relative = path.relative(process.cwd(), absoluteEntry);
  if (path.isAbsolute(entry) || entry.includes(':') || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('Invalid candidate module path');
  }
  // Suppress ordinary logs. Raw descriptor output still belongs to the candidate process,
  // and the host validates the exact packet as an untrusted value for this case only.
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  const result = await runCase({ entry: absoluteEntry, exportName, args: inputs[0] });
  const returned = hasOwn(result, 'json');
  const observation = returned ? `{"returned":true,"value":${result.json}}`
    : `{"returned":false,"reason":${jsonStringify(reasons[result.reason])}}`;
  write(1, `{"observations":[${observation}]}`);
  process.exitCode = returned ? 0 : 1;
}

if (require.main === module) {
  report().catch(() => { process.exitCode = 1; });
}
