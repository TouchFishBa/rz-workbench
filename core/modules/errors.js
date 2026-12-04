'use strict';
/* ============================================================
 * 统一错误码与返回格式  ·  Node / 浏览器同构（UMD）
 * 所有模块接口恒返回 { success, data, error }
 * ============================================================ */
;(function (root) {
  const NS = (root.WBCore = root.WBCore || {});

  const CODES = {
    OK: 'OK',
    INVALID_PARAMS: 'INVALID_PARAMS',
    VALIDATION_ERROR: 'VALIDATION_ERROR',
    NOT_FOUND: 'NOT_FOUND',
    DUPLICATE: 'DUPLICATE',
    CONFLICT: 'CONFLICT',
    MODULE_NOT_FOUND: 'MODULE_NOT_FOUND',
    MODULE_DISABLED: 'MODULE_DISABLED',
    MODULE_ALREADY_EXISTS: 'MODULE_ALREADY_EXISTS',
    MODULE_BUILTIN_LOCKED: 'MODULE_BUILTIN_LOCKED',
    PERMISSION_DENIED: 'PERMISSION_DENIED',
    METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
    UNKNOWN_ACTION: 'UNKNOWN_ACTION',
    UNKNOWN_METHOD: 'UNKNOWN_METHOD',
    CONFIRM_REQUIRED: 'CONFIRM_REQUIRED',
    CONFIRM_EXPIRED: 'CONFIRM_EXPIRED',
    AGENT_NO_MODULE: 'AGENT_NO_MODULE',
    AGENT_WRITE_RESTRICTED: 'AGENT_WRITE_RESTRICTED',
    LLM_ERROR: 'LLM_ERROR',
    LLM_NOT_CONFIGURED: 'LLM_NOT_CONFIGURED',
    STORAGE_ERROR: 'STORAGE_ERROR',
    UPGRADE_INVALID: 'UPGRADE_INVALID',
    INTERNAL_ERROR: 'INTERNAL_ERROR',
    // 模块化工作台（工作区沙箱 / 审计 / 回滚）
    WORKSPACE_DENIED: 'WORKSPACE_DENIED',
    PATH_ESCAPE_DENIED: 'PATH_ESCAPE_DENIED',
    AUDIT_PROTECTED: 'AUDIT_PROTECTED',
    CROSS_USER_DENIED: 'CROSS_USER_DENIED',
    CROSS_WORKSPACE_DENIED: 'CROSS_WORKSPACE_DENIED',
    CIRCULAR_DEPENDENCY: 'CIRCULAR_DEPENDENCY',
    CHANGE_NOT_FOUND: 'CHANGE_NOT_FOUND',
    TRANSACTION_FAILED: 'TRANSACTION_FAILED',
    ROLLBACK_FAILED: 'ROLLBACK_FAILED',
    // 中枢控制器（UI 命令通道）
    UI_UNAVAILABLE: 'UI_UNAVAILABLE',
    UI_TIMEOUT: 'UI_TIMEOUT',
    UI_EXEC_FAILED: 'UI_EXEC_FAILED',
    DEV_MODE_DISABLED: 'DEV_MODE_DISABLED',
  };

  const MESSAGES = {
    INVALID_PARAMS: '参数无效',
    VALIDATION_ERROR: '数据校验未通过',
    NOT_FOUND: '记录不存在',
    DUPLICATE: '已存在相同记录',
    CONFLICT: '文件或候选版本已变化，请重新读取后再试',
    MODULE_NOT_FOUND: '未找到对应模块',
    MODULE_DISABLED: '模块已停用',
    MODULE_ALREADY_EXISTS: '同名模块已存在',
    MODULE_BUILTIN_LOCKED: '内置模块不允许卸载',
    PERMISSION_DENIED: '当前调用方没有该权限',
    METHOD_NOT_ALLOWED: '不允许调用该方法',
    UNKNOWN_ACTION: '未知操作',
    UNKNOWN_METHOD: '未知接口',
    CONFIRM_REQUIRED: '写操作需要先展示变更预览并经用户确认',
    CONFIRM_EXPIRED: '变更预览已失效，请重新发起',
    AGENT_NO_MODULE: '未找到对应模块，是否创建新模块？',
    AGENT_WRITE_RESTRICTED: 'Agent 仅可执行受限写操作，且必须经确认',
    LLM_ERROR: '模型调用失败',
    LLM_NOT_CONFIGURED: '尚未配置模型，已使用内置离线意图引擎',
    STORAGE_ERROR: '数据读写失败',
    UPGRADE_INVALID: '升级版本必须高于当前版本',
    INTERNAL_ERROR: '内部错误',
    WORKSPACE_DENIED: '目标不在当前工作区内，已拒绝',
    PATH_ESCAPE_DENIED: '路径越界（绝对路径 / 跨盘 / .. 逃逸），已拒绝',
    AUDIT_PROTECTED: '审计与快照目录受保护，不允许改写',
    CROSS_USER_DENIED: '跨用户操作被拒绝',
    CROSS_WORKSPACE_DENIED: '跨工作区操作被拒绝',
    CIRCULAR_DEPENDENCY: '检测到循环依赖',
    CHANGE_NOT_FOUND: '找不到这条变更记录',
    TRANSACTION_FAILED: '事务执行失败，已自动回滚',
    ROLLBACK_FAILED: '回滚失败',
    UI_UNAVAILABLE: '当前没有可用的工作台界面（界面未上报或已离开），无法执行 UI 操作',
    UI_TIMEOUT: '界面在规定时间内没有响应这条 UI 命令',
    UI_EXEC_FAILED: '界面执行这条 UI 命令失败',
    DEV_MODE_DISABLED: '代码文件工具默认关闭；请用户在设置页打开开发者模式后再用',
  };

  /** 成功结果 */
  function ok(data) {
    return { success: true, data: data === undefined ? null : data, error: null };
  }

  /** 失败结果：error 恒为 { code, message, details? } */
  function fail(code, message, details) {
    const c = CODES[code] ? code : 'INTERNAL_ERROR';
    const error = { code: c, message: message || MESSAGES[c] || c };
    if (details !== undefined) error.details = details;
    return { success: false, data: null, error };
  }

  /** 把抛出的异常转成统一失败结果 */
  function fromError(err) {
    if (err && err.__wbResult) return err.__wbResult;
    const code = err && err.code && CODES[err.code] ? err.code : 'INTERNAL_ERROR';
    return fail(code, err && err.message ? err.message : String(err));
  }

  /** 包装同步函数：已是 Result 则原样返回，否则包成 ok / fail */
  function attempt(fn) {
    try {
      const value = fn();
      return value && typeof value === 'object' && typeof value.success === 'boolean' ? value : ok(value);
    } catch (err) {
      return fromError(err);
    }
  }

  /** 包装异步函数 */
  async function attemptAsync(fn) {
    try {
      const value = await fn();
      return value && typeof value === 'object' && typeof value.success === 'boolean' ? value : ok(value);
    } catch (err) {
      return fromError(err);
    }
  }

  /** 抛出带错误码的异常，供内部层层传递 */
  function raise(code, message, details) {
    const r = fail(code, message, details);
    const e = new Error(r.error.message);
    e.code = r.error.code;
    e.__wbResult = r;
    throw e;
  }

  function isOk(result) { return !!(result && result.success); }

  const Errors = { CODES, MESSAGES, ok, fail, fromError, attempt, attemptAsync, raise, isOk };
  NS.Errors = Errors;
  if (typeof module === 'object' && module.exports) module.exports = Errors;
})(typeof globalThis !== 'undefined' ? globalThis : this);
