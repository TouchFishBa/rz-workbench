using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace MyIp
{
    public sealed class WindowsSandboxFailure : Exception
    {
        internal WindowsSandboxFailure(string message) : base(message) { }
    }

    public sealed class WindowsSandboxResult
    {
        public int? ExitCode { get; internal set; }
        public string Stdout { get; internal set; }
        public string Stderr { get; internal set; }
        public bool TimedOut { get; internal set; }
        public bool Cancelled { get; internal set; }
        public bool StartupReady { get; internal set; }
        public bool StartupExchanged { get; internal set; }
    }

    public static class WindowsSandbox
    {
        private const uint WaitComplete = 0;
        private const uint WaitTimedOut = 258;
        private const int OutputLimit = 32 * 1024;
        private const int StartupLineLimit = 4096;
        private const string StartupReadyLine = "{\"type\":\"ready\"}";
        private static readonly Encoding StartupUtf8 = new UTF8Encoding(false, true);
        private const int TokenIsAppContainer = 29;
        private const int TokenCapabilities = 30;
        private const int TokenAppContainerSid = 31;
        // registryRead is needed for the Winsock initialization performed by stock Windows Node.js.
        private const string RegistryReadSid = "S-1-15-3-1024-1065365936-1281604716-3511738428-1654721687-432734479-3232135806-4053264122-3456934681";

        public static WindowsSandboxResult Run(string executable, string[] arguments, string workDir,
            string runtimeDir, string scratchDir, string cancelFile, int timeoutMs, string[] startupInputs = null, bool skill = false)
        {
            if (timeoutMs <= 0) throw new WindowsSandboxFailure("Invalid Windows AppContainer timeout.");
            byte[][] startupLines = EncodeStartupInputs(startupInputs);
            executable = LocalPath(executable);
            workDir = LocalPath(workDir);
            runtimeDir = LocalPath(runtimeDir);
            scratchDir = LocalPath(scratchDir);
            if (!String.IsNullOrEmpty(cancelFile)) cancelFile = LocalPath(cancelFile);
            string executableName = Path.GetFileName(executable);
            if ((!executableName.Equals("node.exe", StringComparison.OrdinalIgnoreCase) &&
                 !(skill && executableName.Equals("python.exe", StringComparison.OrdinalIgnoreCase))) ||
                (skill && startupLines != null) ||
                !Path.GetDirectoryName(executable).Equals(runtimeDir, StringComparison.OrdinalIgnoreCase) ||
                Overlap(workDir, runtimeDir) || Overlap(workDir, scratchDir) || Overlap(runtimeDir, scratchDir) ||
                (!String.IsNullOrEmpty(cancelFile) &&
                    (Overlap(cancelFile, workDir) || Overlap(cancelFile, runtimeDir) || Overlap(cancelFile, scratchDir))))
                throw new WindowsSandboxFailure("Invalid Windows AppContainer directories.");

            if (IsCancelled(cancelFile)) return EmptyCancelledResult();

            // These directories are private, disposable copies managed by the caller. Never grant access to
            // a reparse point or a file with another link to the same underlying NTFS file.
            List<string> candidate;
            var runtime = new List<string> { runtimeDir, executable };
            try
            {
                RequireLocalDirectory(workDir);
                RequireLocalDirectory(runtimeDir);
                RequireLocalDirectory(scratchDir);
                if (!String.IsNullOrEmpty(cancelFile)) RequireLocalDirectory(Path.GetDirectoryName(cancelFile));
                RequireSingleLink(executable);
                if (skill) runtime = CheckStagedTree(runtimeDir);
                string buildDriver = Path.Combine(runtimeDir, "build-js.cjs");
                foreach (string name in new[] { "check-js.cjs", "check-files.json", "test-js.cjs", "test-files.json",
                    "accept-js.cjs", "accept-files.json", "http-js.cjs", "http-files.json" })
                {
                    string asset = Path.Combine(runtimeDir, name);
                    if (skill || !File.Exists(asset)) continue;
                    RequireSingleLink(asset);
                    runtime.Add(asset);
                }
                if (!skill && arguments.Length == 1 && arguments[0].Equals(buildDriver, StringComparison.OrdinalIgnoreCase))
                {
                    string manifest = Path.Combine(runtimeDir, "build-files.json");
                    RequireSingleLink(buildDriver);
                    RequireSingleLink(manifest);
                    runtime.Add(buildDriver);
                    runtime.Add(manifest);
                    string npm = Path.Combine(runtimeDir, "npm");
                    RequireLocalDirectory(npm);
                    RequireSingleLink(Path.Combine(npm, "bin", "npm-cli.js"));
                    runtime.AddRange(CheckStagedTree(npm));
                    string cache = Path.Combine(runtimeDir, "cache");
                    RequireLocalDirectory(cache);
                    runtime.AddRange(CheckStagedTree(cache, CheckBuildCacheEntry));
                }
                if (Directory.GetFileSystemEntries(scratchDir).Length != 0)
                    throw new WindowsSandboxFailure("Windows AppContainer scratch directory must be empty.");
                candidate = CheckStagedTree(workDir);
            }
            catch (WindowsSandboxFailure) { throw; }
            catch (Exception) { throw new WindowsSandboxFailure("Could not validate Windows AppContainer files."); }

            string profile = "MyIP.Engineering." + Guid.NewGuid().ToString("N");
            IntPtr sid;
            int created = CreateAppContainerProfile(profile, profile, "My-IP engineering check", IntPtr.Zero, 0, out sid);
            if (created != 0) throw NativeFailure("CreateAppContainerProfile", created);
            WindowsSandboxResult result;
            int deleted = 0;
            try
            {
                var account = new SecurityIdentifier(sid);
                try
                {
                    if (skill)
                    {
                        SetLowIntegrity(workDir);
                        Grant(workDir, account, true);
                    }
                    else foreach (string entry in candidate) Grant(entry, account, false);
                    foreach (string entry in runtime) Grant(entry, account, false);
                    SetLowIntegrity(scratchDir);
                    Grant(scratchDir, account, true);
                }
                catch (WindowsSandboxFailure) { throw; }
                catch (Exception) { throw new WindowsSandboxFailure("Could not set Windows AppContainer file permissions."); }

                result = IsCancelled(cancelFile) ? EmptyCancelledResult() :
                    RunProcess(sid, executable, arguments, workDir, runtimeDir, scratchDir, cancelFile, timeoutMs, startupLines);
            }
            finally
            {
                FreeSid(sid);
                deleted = DeleteAppContainerProfile(profile);
            }
            if (deleted != 0) throw NativeFailure("DeleteAppContainerProfile", deleted);
            return result;
        }

        private static WindowsSandboxResult EmptyCancelledResult()
        {
            return new WindowsSandboxResult { Cancelled = true, Stdout = "", Stderr = "" };
        }

        private static bool IsCancelled(string cancelFile)
        {
            return !String.IsNullOrEmpty(cancelFile) && File.Exists(cancelFile);
        }

        private static string LocalPath(string value)
        {
            if (String.IsNullOrWhiteSpace(value) || value.Length < 4 || value[1] != ':' ||
                value[2] != '\\' || !Char.IsLetter(value[0]) || value.IndexOf(':', 2) >= 0 ||
                value.IndexOf('\0') >= 0 || value.IndexOf('/') >= 0)
                throw new WindowsSandboxFailure("Windows AppContainer requires a local absolute path.");
            string full = Path.GetFullPath(value).TrimEnd('\\');
            if (full.Length < 4) throw new WindowsSandboxFailure("Windows AppContainer requires a non-root directory.");
            return full;
        }

        private static bool Overlap(string first, string second)
        {
            return first.Equals(second, StringComparison.OrdinalIgnoreCase) ||
                first.StartsWith(second + "\\", StringComparison.OrdinalIgnoreCase) ||
                second.StartsWith(first + "\\", StringComparison.OrdinalIgnoreCase);
        }

        private static void RequireLocalDirectory(string path)
        {
            var drive = new DriveInfo(Path.GetPathRoot(path));
            if (drive.DriveType != DriveType.Fixed || !drive.DriveFormat.Equals("NTFS", StringComparison.OrdinalIgnoreCase))
                throw new WindowsSandboxFailure("Windows AppContainer requires a local NTFS volume.");
            for (var dir = new DirectoryInfo(path); dir.Parent != null; dir = dir.Parent)
            {
                FileAttributes attributes = File.GetAttributes(dir.FullName);
                if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                    throw new WindowsSandboxFailure("Windows AppContainer directory is invalid or redirects elsewhere.");
            }
        }

        private static List<string> CheckStagedTree(string root, Action<string, bool> validate = null)
        {
            var pending = new Stack<string>();
            var entries = new List<string> { root };
            pending.Push(root);
            while (pending.Count != 0)
            {
                foreach (string entry in Directory.EnumerateFileSystemEntries(pending.Pop()))
                {
                    FileAttributes attributes = File.GetAttributes(entry);
                    if ((attributes & FileAttributes.ReparsePoint) != 0)
                        throw new WindowsSandboxFailure("Windows AppContainer candidate contains a reparse point.");
                    bool directory = (attributes & FileAttributes.Directory) != 0;
                    if (validate != null) validate(entry.Substring(root.Length + 1), directory);
                    if (directory) pending.Push(entry);
                    else RequireSingleLink(entry);
                    entries.Add(entry);
                }
            }
            return entries;
        }

        private static bool IsLowerHex(string value, int length)
        {
            if (value.Length != length) return false;
            foreach (char digit in value)
                if ((digit < '0' || digit > '9') && (digit < 'a' || digit > 'f')) return false;
            return true;
        }

        private static void CheckBuildCacheEntry(string relative, bool directory)
        {
            string[] parts = relative.Split('\\');
            bool valid = directory == (parts.Length < 6) && parts.Length <= 6 && parts[0] == "_cacache" &&
                (parts.Length < 2 || parts[1] == "content-v2") && (parts.Length < 3 || parts[2] == "sha512") &&
                (parts.Length < 4 || IsLowerHex(parts[3], 2)) && (parts.Length < 5 || IsLowerHex(parts[4], 2)) &&
                (parts.Length < 6 || IsLowerHex(parts[5], 124));
            if (!valid) throw new WindowsSandboxFailure("Windows AppContainer cache contains an unexpected entry.");
        }

        private static void RequireSingleLink(string file)
        {
            // OPEN_REPARSE_POINT ensures the check inspects the link itself instead of its target.
            using (SafeFileHandle handle = CreateFile(file, 0, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero))
            {
                if (handle.IsInvalid) throw LastError("CreateFile (file identity)");
                FileInformation info;
                if (!GetFileInformationByHandle(handle, out info)) throw LastError("GetFileInformationByHandle");
                if (info.LinkCount != 1 ||
                    (info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                    throw new WindowsSandboxFailure("Windows AppContainer refuses hardlinks and reparse points.");
            }
        }

        private static void Grant(string path, SecurityIdentifier account, bool writable)
        {
            bool directory = (File.GetAttributes(path) & FileAttributes.Directory) != 0;
            FileSystemSecurity security = directory ? (FileSystemSecurity)Directory.GetAccessControl(path) : File.GetAccessControl(path);
            var inheritance = writable ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None;
            var rights = writable ? FileSystemRights.Modify : FileSystemRights.ReadAndExecute;
            security.AddAccessRule(new FileSystemAccessRule(account, rights, inheritance, PropagationFlags.None, AccessControlType.Allow));
            if (!writable)
            {
                const FileSystemRights denied = FileSystemRights.Write | FileSystemRights.Delete |
                    FileSystemRights.DeleteSubdirectoriesAndFiles | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
                security.AddAccessRule(new FileSystemAccessRule(account, denied, AccessControlType.Deny));
            }
            if (directory) Directory.SetAccessControl(path, (DirectorySecurity)security);
            else File.SetAccessControl(path, (FileSecurity)security);
        }

        private static void SetLowIntegrity(string path)
        {
            IntPtr descriptor;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptor("S:(ML;OICI;NW;;;LW)", 1, out descriptor, IntPtr.Zero))
                throw LastError("ConvertStringSecurityDescriptorToSecurityDescriptor");
            try
            {
                bool present, defaulted;
                IntPtr sacl;
                if (!GetSecurityDescriptorSacl(descriptor, out present, out sacl, out defaulted) || !present)
                    throw LastError("GetSecurityDescriptorSacl");
                // SE_FILE_OBJECT and LABEL_SECURITY_INFORMATION affect only the integrity label.
                uint error = SetNamedSecurityInfo(path, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
                if (error != 0) throw NativeFailure("SetNamedSecurityInfo (scratch integrity)", unchecked((int)error));
            }
            finally { LocalFree(descriptor); }
        }

        private static WindowsSandboxResult RunProcess(IntPtr sid, string executable, string[] arguments,
            string workDir, string runtimeDir, string scratchDir, string cancelFile, int timeoutMs, byte[][] startupLines)
        {
            using (var stdin = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable))
            using (var stdout = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
            using (var stderr = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
            using (var attributes = new ProcessAttributes(4))
            {
                IntPtr job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) throw LastError("CreateJobObject");
                var process = new ProcessInformation();
                IntPtr environment = IntPtr.Zero;
                try
                {
                    var limits = new JobLimits();
                    // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS | JOB_MEMORY. No breakaway flags.
                    limits.Basic.Flags = 0x2000 | 0x0008 | 0x0200;
                    limits.Basic.ActiveProcessLimit = 16;
                    limits.JobMemoryLimit = new UIntPtr(1024u * 1024 * 1024);
                    if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits))))
                        throw LastError("SetInformationJobObject");

                    var startup = new StartupInfoEx();
                    startup.Info.Size = (uint)Marshal.SizeOf(typeof(StartupInfoEx));
                    startup.Info.Flags = 0x00000100; // STARTF_USESTDHANDLES
                    startup.Info.StdInput = stdin.ClientSafePipeHandle.DangerousGetHandle();
                    startup.Info.StdOutput = stdout.ClientSafePipeHandle.DangerousGetHandle();
                    startup.Info.StdError = stderr.ClientSafePipeHandle.DangerousGetHandle();
                    startup.Attributes = attributes.Pointer;
                    attributes.AddHandles(0x00020002, startup.Info.StdInput, startup.Info.StdOutput, startup.Info.StdError);
                    IntPtr registryRead = attributes.KeepSid(new SecurityIdentifier(RegistryReadSid));
                    IntPtr capability = attributes.Keep(new SidAndAttributes { Sid = registryRead, Attributes = 4 }); // SE_GROUP_ENABLED
                    attributes.Add(0x00020009, new SecurityCapabilities { AppContainerSid = sid, Capabilities = capability, Count = 1 });
                    // Assign the job atomically during process creation. Closing the launcher can never
                    // strand a process between CreateProcess and assignment to the job.
                    attributes.AddHandles(0x0002000D, job);
                    attributes.Add(0x0002000F, 1u); // ALL_APPLICATION_PACKAGES_POLICY: opt out (LPAC)

                    string windows = Directory.GetParent(Environment.SystemDirectory).FullName;
                    // Windows needs LOCALAPPDATA in the explicit environment block to initialize its profile.
                    string appData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                    environment = Marshal.StringToHGlobalUni("LOCALAPPDATA=" + appData +
                        // Windows can redirect TEMP and TMP into the AppContainer profile.
                        "\0MY_IP_SANDBOX_SCRATCH=" + scratchDir +
                        // Staging forbids links. Avoid Node's realpath walk through unreadable ancestor directories.
                        "\0NODE_OPTIONS=--preserve-symlinks --preserve-symlinks-main" +
                        "\0PATH=" + runtimeDir + "\0SystemRoot=" + windows +
                        "\0TEMP=" + scratchDir + "\0TMP=" + scratchDir + "\0WINDIR=" + windows + "\0");
                    var command = new StringBuilder(Quote(executable));
                    foreach (string argument in arguments) command.Append(' ').Append(Quote(argument));
                    // EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED | CREATE_NO_WINDOW.
                    if (!CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08080404,
                        environment, workDir, ref startup, out process)) throw LastError("CreateProcess (LPAC)");

                    VerifyToken(process.Process, sid, registryRead);
                    bool inJob;
                    if (!IsProcessInJob(process.Process, job, out inJob)) throw LastError("IsProcessInJob");
                    if (!inJob) throw new WindowsSandboxFailure("Windows AppContainer process is outside its job.");

                    stdin.DisposeLocalCopyOfClientHandle();
                    stdout.DisposeLocalCopyOfClientHandle();
                    stderr.DisposeLocalCopyOfClientHandle();
                    Task<string> readStdout = null;
                    Task<StartupExchange> exchange = null;
                    if (startupLines == null)
                    {
                        stdin.Dispose(); // Ordinary checks get EOF without any inherited host input.
                        readStdout = ReadOutput(stdout);
                    }
                    else
                    {
                        // Anonymous pipes use blocking I/O. A dedicated worker owns the protocol and
                        // stdin handle while this thread continues monitoring job timeout/cancellation.
                        exchange = Task.Factory.StartNew(() => ExchangeStartup(stdin, stdout, startupLines),
                            CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
                    }
                    Task<string> readStderr = ReadOutput(stderr);

                    if (ResumeThread(process.Thread) != 1) throw LastError("ResumeThread");
                    var result = new WindowsSandboxResult();
                    var elapsed = Stopwatch.StartNew();
                    while (true)
                    {
                        result.Cancelled = IsCancelled(cancelFile);
                        long remaining = timeoutMs - elapsed.ElapsedMilliseconds;
                        result.TimedOut = !result.Cancelled && remaining <= 0;
                        if (result.Cancelled || result.TimedOut) break;
                        if (exchange != null && exchange.IsCompleted &&
                            (exchange.Status != TaskStatus.RanToCompletion || !exchange.Result.Complete)) break;

                        uint wait = WaitForSingleObject(process.Process, (uint)Math.Min(50, remaining));
                        if (wait == WaitTimedOut) continue;
                        if (wait != WaitComplete) throw LastError("WaitForSingleObject");
                        uint exitCode;
                        if (!GetExitCodeProcess(process.Process, out exitCode)) throw LastError("GetExitCodeProcess");
                        result.ExitCode = unchecked((int)exitCode);
                        break;
                    }

                    // Closing the last job handle terminates any remaining descendants, including if the
                    // primary process exited normally while leaving a detached subprocess behind.
                    if (!CloseHandle(job)) throw LastError("CloseHandle (job)");
                    job = IntPtr.Zero;
                    if (WaitForSingleObject(process.Process, 5000) != WaitComplete ||
                        !Task.WaitAll(new Task[] { (Task)exchange ?? readStdout, readStderr }, 5000))
                        throw new WindowsSandboxFailure("Windows AppContainer process did not finish cleanup.");
                    if (exchange == null)
                    {
                        result.Stdout = readStdout.Result;
                    }
                    else
                    {
                        result.Stdout = exchange.Result.Stdout;
                        result.StartupReady = exchange.Result.Ready;
                        result.StartupExchanged = exchange.Result.Complete && result.ExitCode == 0 && !result.TimedOut && !result.Cancelled;
                    }
                    result.Stderr = readStderr.Result;
                    return result;
                }
                finally
                {
                    if (job != IntPtr.Zero)
                    {
                        CloseHandle(job);
                        if (process.Process != IntPtr.Zero) WaitForSingleObject(process.Process, 5000);
                    }
                    if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
                    if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
                    if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
                }
            }
        }

        private static Task<string> ReadOutput(Stream pipe)
        {
            return Task.Factory.StartNew(() =>
            {
                using (var captured = new MemoryStream())
                {
                    var buffer = new byte[8192];
                    int count;
                    while ((count = pipe.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        int keep = Math.Min(count, OutputLimit - (int)captured.Length);
                        captured.Write(buffer, 0, keep);
                    }
                    return Encoding.UTF8.GetString(captured.ToArray());
                }
            }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        }

        private static byte[][] EncodeStartupInputs(string[] inputs)
        {
            if (inputs == null) return null;
            if (inputs.Length < 1 || inputs.Length > 5)
                throw new WindowsSandboxFailure("Windows AppContainer requires one to five startup inputs.");
            var encoded = new byte[inputs.Length][];
            for (int i = 0; i < inputs.Length; i++)
            {
                string line = inputs[i];
                if (line == null || line.Length > StartupLineLimit || line.IndexOfAny(new[] { '\r', '\n' }) >= 0 ||
                    !new StartupJson(line).IsValid())
                    throw new WindowsSandboxFailure("Windows AppContainer startup input is not a valid JSON line.");
                byte[] bytes = StartupUtf8.GetBytes(line + "\n");
                if (bytes.Length > StartupLineLimit + 1)
                    throw new WindowsSandboxFailure("Windows AppContainer startup input exceeds the line limit.");
                encoded[i] = bytes;
            }
            return encoded;
        }

        private sealed class StartupExchange
        {
            public string Stdout = "";
            public bool Ready;
            public bool Complete;
        }

        private static StartupExchange ExchangeStartup(Stream stdin, Stream stdout, byte[][] inputs)
        {
            var result = new StartupExchange();
            var output = new StartupOutput(stdout);
            var transcript = new StringBuilder();
            try
            {
                // Reject output already buffered after a complete line. Each later line must be
                // produced in response to the next write. The host also checks its random request ID.
                string line = output.ReadLine();
                if (!String.Equals(line, StartupReadyLine, StringComparison.Ordinal)) return result;
                result.Ready = true;
                transcript.Append(line).Append('\n');
                foreach (byte[] input in inputs)
                {
                    if (output.HasBufferedOutput) return result;
                    stdin.Write(input, 0, input.Length);
                    line = output.ReadLine();
                    if (line == null || !new StartupJson(line).IsValid()) return result;
                    transcript.Append(line).Append('\n');
                }
                stdin.Dispose();
                // Even an extra blank line or unterminated byte after the final response is invalid.
                result.Complete = !output.HasBufferedOutput && stdout.ReadByte() == -1;
                return result;
            }
            catch (IOException) { return result; }
            catch (DecoderFallbackException) { return result; }
            finally
            {
                result.Stdout = transcript.ToString();
                stdin.Dispose();
            }
        }

        private sealed class StartupOutput
        {
            private readonly Stream output;
            private readonly byte[] chunk = new byte[1024];
            private readonly byte[] line = new byte[StartupLineLimit + 1];
            private int next;
            private int end;

            public StartupOutput(Stream output) { this.output = output; }
            public bool HasBufferedOutput { get { return next < end; } }

            public string ReadLine()
            {
                int length = 0;
                while (true)
                {
                    if (!HasBufferedOutput)
                    {
                        end = output.Read(chunk, 0, chunk.Length);
                        next = 0;
                        if (end == 0) return null;
                    }
                    byte value = chunk[next++];
                    if (value == '\n')
                    {
                        if (length != 0 && line[length - 1] == '\r') length--;
                        if (length > StartupLineLimit || Array.IndexOf(line, (byte)'\r', 0, length) >= 0) return null;
                        return StartupUtf8.GetString(line, 0, length);
                    }
                    if (length == line.Length) return null;
                    line[length++] = value;
                }
            }
        }

        // The legacy .NET Framework JSON readers accept non-JSON tokens such as NaN and
        // leading-zero numbers. Only advance the exchange on an RFC 8259 value.
        private sealed class StartupJson
        {
            private readonly string text;
            private int next;

            public StartupJson(string text) { this.text = text; }

            public bool IsValid()
            {
                if (!ReadValue(0)) return false;
                SkipSpace();
                return next == text.Length;
            }

            private bool ReadValue(int depth)
            {
                SkipSpace();
                if (depth > 48 || next == text.Length) return false;
                switch (text[next])
                {
                    case '{': return ReadContainer(true, depth);
                    case '[': return ReadContainer(false, depth);
                    case '"': return ReadString();
                    case 't': return ReadLiteral("true");
                    case 'f': return ReadLiteral("false");
                    case 'n': return ReadLiteral("null");
                    default: return ReadNumber();
                }
            }

            private bool ReadContainer(bool objectValue, int depth)
            {
                next++;
                char end = objectValue ? '}' : ']';
                SkipSpace();
                if (Take(end)) return true;
                do
                {
                    SkipSpace();
                    if (objectValue)
                    {
                        if (!ReadString()) return false;
                        SkipSpace();
                        if (!Take(':')) return false;
                    }
                    if (!ReadValue(depth + 1)) return false;
                    SkipSpace();
                    if (Take(end)) return true;
                } while (Take(','));
                return false;
            }

            private bool ReadString()
            {
                if (!Take('"')) return false;
                while (next < text.Length)
                {
                    char value = text[next++];
                    if (value == '"') return true;
                    if (value < 0x20) return false;
                    if (value != '\\') continue;
                    if (next == text.Length) return false;
                    char escape = text[next++];
                    if (escape == 'u')
                    {
                        for (int i = 0; i < 4; i++)
                        {
                            if (next == text.Length || !Uri.IsHexDigit(text[next++])) return false;
                        }
                    }
                    else if ("\"\\/bfnrt".IndexOf(escape) < 0) return false;
                }
                return false;
            }

            private bool ReadNumber()
            {
                Take('-');
                if (!Take('0') && !ReadDigits()) return false;
                if (Take('.') && !ReadDigits()) return false;
                if (!Take('e') && !Take('E')) return true;
                if (!Take('+')) Take('-');
                return ReadDigits();
            }

            private bool ReadDigits()
            {
                int start = next;
                while (next < text.Length && text[next] >= '0' && text[next] <= '9') next++;
                return next != start;
            }

            private bool ReadLiteral(string literal)
            {
                foreach (char value in literal) if (!Take(value)) return false;
                return true;
            }

            private void SkipSpace()
            {
                while (next < text.Length && (text[next] == ' ' || text[next] == '\t')) next++;
            }

            private bool Take(char value)
            {
                if (next == text.Length || text[next] != value) return false;
                next++;
                return true;
            }
        }

        private static string Quote(string value)
        {
            if (value == null || value.IndexOf('\0') >= 0)
                throw new WindowsSandboxFailure("Invalid Windows AppContainer command argument.");
            var quoted = new StringBuilder("\"");
            int slashes = 0;
            foreach (char character in value)
            {
                if (character == '\\') { slashes++; continue; }
                quoted.Append('\\', character == '"' ? 2 * slashes + 1 : slashes);
                quoted.Append(character);
                slashes = 0;
            }
            return quoted.Append('\\', 2 * slashes).Append('"').ToString();
        }

        private static void VerifyToken(IntPtr process, IntPtr expectedSid, IntPtr registryRead)
        {
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) throw LastError("OpenProcessToken");
            IntPtr buffer = Marshal.AllocHGlobal(128);
            try
            {
                ReadToken(token, TokenIsAppContainer, buffer);
                if (Marshal.ReadInt32(buffer) != 1)
                    throw new WindowsSandboxFailure("Windows child process has no AppContainer token.");
                ReadToken(token, TokenCapabilities, buffer);
                if (Marshal.ReadInt32(buffer) != 1 || !EqualSid(Marshal.ReadIntPtr(buffer, IntPtr.Size), registryRead))
                    throw new WindowsSandboxFailure("Windows AppContainer token has unexpected capabilities.");
                ReadToken(token, TokenAppContainerSid, buffer);
                IntPtr actualSid = Marshal.ReadIntPtr(buffer);
                if (actualSid == IntPtr.Zero || !EqualSid(actualSid, expectedSid))
                    throw new WindowsSandboxFailure("Windows AppContainer token does not match its fresh profile.");
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
                CloseHandle(token);
            }
        }

        private static void ReadToken(IntPtr token, int kind, IntPtr buffer)
        {
            uint returned;
            if (!GetTokenInformation(token, kind, buffer, 128, out returned))
                throw LastError("GetTokenInformation (class " + kind + ")");
        }

        private static WindowsSandboxFailure LastError(string operation)
        {
            return NativeFailure(operation, Marshal.GetLastWin32Error());
        }

        private static WindowsSandboxFailure NativeFailure(string operation, int error)
        {
            return new WindowsSandboxFailure(operation + " failed (0x" + error.ToString("X8") + ").");
        }

        private sealed class ProcessAttributes : IDisposable
        {
            public IntPtr Pointer { get; private set; }
            private readonly List<IntPtr> values = new List<IntPtr>();

            public ProcessAttributes(int count)
            {
                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, count, 0, ref size);
                if (size == IntPtr.Zero) throw LastError("InitializeProcThreadAttributeList (size)");
                Pointer = Marshal.AllocHGlobal(size);
                if (InitializeProcThreadAttributeList(Pointer, count, 0, ref size)) return;
                var error = LastError("InitializeProcThreadAttributeList");
                Marshal.FreeHGlobal(Pointer);
                throw error;
            }

            public void Add<T>(int kind, T value) where T : struct
            {
                Update(kind, Keep(value), Marshal.SizeOf(typeof(T)));
            }

            public IntPtr Keep<T>(T value) where T : struct
            {
                IntPtr address = Allocate(Marshal.SizeOf(typeof(T)));
                Marshal.StructureToPtr(value, address, false);
                return address;
            }

            public IntPtr KeepSid(SecurityIdentifier sid)
            {
                var binary = new byte[sid.BinaryLength];
                sid.GetBinaryForm(binary, 0);
                IntPtr address = Allocate(binary.Length);
                Marshal.Copy(binary, 0, address, binary.Length);
                return address;
            }

            public void AddHandles(int kind, params IntPtr[] handles)
            {
                int size = handles.Length * IntPtr.Size;
                IntPtr address = Allocate(size);
                Marshal.Copy(handles, 0, address, handles.Length);
                Update(kind, address, size);
            }

            private IntPtr Allocate(int size)
            {
                IntPtr address = Marshal.AllocHGlobal(size);
                values.Add(address);
                return address;
            }

            private void Update(int kind, IntPtr address, int size)
            {
                if (!UpdateProcThreadAttribute(Pointer, 0, new IntPtr(kind), address, new IntPtr(size), IntPtr.Zero, IntPtr.Zero))
                    throw LastError("UpdateProcThreadAttribute (0x" + kind.ToString("X") + ")");
            }

            public void Dispose()
            {
                DeleteProcThreadAttributeList(Pointer);
                Marshal.FreeHGlobal(Pointer);
                foreach (IntPtr address in values) Marshal.FreeHGlobal(address);
            }
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfo
        {
            public uint Size;
            public string Reserved, Desktop, Title;
            public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
            public ushort ShowWindow, ReservedSize;
            public IntPtr ReservedBytes, StdInput, StdOutput, StdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct StartupInfoEx { public StartupInfo Info; public IntPtr Attributes; }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInformation { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityCapabilities { public IntPtr AppContainerSid, Capabilities; public uint Count, Reserved; }

        [StructLayout(LayoutKind.Sequential)]
        private struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicJobLimits
        {
            public long PerProcessUserTime, PerJobUserTime;
            public uint Flags;
            public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JobLimits
        {
            public BasicJobLimits Basic;
            public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct FileInformation
        {
            public FileAttributes Attributes;
            public uint CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
            public uint VolumeSerial, SizeHigh, SizeLow, LinkCount, IndexHigh, IndexLow;
        }

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int DeleteAppContainerProfile(string name);
        [DllImport("advapi32.dll")]
        private static extern IntPtr FreeSid(IntPtr sid);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, uint size, out uint returned);
        [DllImport("advapi32.dll")]
        private static extern bool EqualSid(IntPtr first, IntPtr second);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string text, uint revision, out IntPtr descriptor, IntPtr size);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetSecurityDescriptorSacl(IntPtr descriptor, out bool present, out IntPtr sacl, out bool defaulted);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        private static extern uint SetNamedSecurityInfo(string name, int type, uint information, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
        [DllImport("kernel32.dll")]
        private static extern IntPtr LocalFree(IntPtr memory);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation information);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr kind, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
        [DllImport("kernel32.dll")]
        private static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes,
            IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string currentDirectory,
            ref StartupInfoEx startup, out ProcessInformation process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);
    }
}
