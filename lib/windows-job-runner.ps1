$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

try {
	$requestLine = [Console]::In.ReadLine()
	if ([string]::IsNullOrWhiteSpace($requestLine)) { throw 'Invalid process request' }
	$request = $requestLine | ConvertFrom-Json
	if ([string]::IsNullOrWhiteSpace([string]$request.command) -or $null -eq $request.args -or
		[string]::IsNullOrWhiteSpace([string]$request.readyToken) -or [string]::IsNullOrWhiteSpace([string]$request.stoppedToken)) {
		throw 'Invalid process request'
	}

	$source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class DshWindowsJobRunner
{
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JobObjectBasicAccountingInformation = 1;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint STILL_ACTIVE = 259;
    private const uint WAIT_OBJECT_0 = 0;
    private const uint WAIT_TIMEOUT = 0x00000102;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint GENERIC_READ = 0x80000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public ushort wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public uint dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaults, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, uint length, IntPtr returnedLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string applicationName, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory, ref STARTUPINFO startupInfo, out PROCESS_INFORMATION processInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int standardHandle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(string name, uint access, uint share, ref SECURITY_ATTRIBUTES attributes, uint creation, uint flags, IntPtr template);

    private static int Failure(string operation)
    {
        int error = Marshal.GetLastWin32Error();
        Console.Error.WriteLine("Windows Job Object runner failed: " + operation + " (Win32=" + error + ")");
        return 255;
    }

    private static string Quote(string value)
    {
        if (value.Length > 0 && value.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0) return value;
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"')
            {
                result.Append('\\', slashes * 2 + 1).Append('"');
                slashes = 0;
                continue;
            }
            result.Append('\\', slashes).Append(ch);
            slashes = 0;
        }
        result.Append('\\', slashes * 2).Append('"');
        return result.ToString();
    }

    private static bool CancelRequested()
    {
        return Volatile.Read(ref _cancelRequested) != 0;
    }

    private static bool StartRequested()
    {
        return Volatile.Read(ref _startRequested) != 0;
    }

    private static int _cancelRequested;
    private static int _startRequested;

    public static int Run(string executable, string[] args, string readyToken, string stoppedToken)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return Failure("CreateJobObject");
        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        bool processCreated = false;
        IntPtr nullInput = IntPtr.Zero;
        try
        {
            var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) return Failure("SetInformationJobObject");

            var startup = new STARTUPINFO();
            startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            startup.dwFlags = STARTF_USESTDHANDLES;
            var security = new SECURITY_ATTRIBUTES();
            security.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
            security.bInheritHandle = true;
            nullInput = CreateFile("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref security, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            if (nullInput == new IntPtr(-1)) { nullInput = IntPtr.Zero; return Failure("CreateFile(NUL)"); }
            startup.hStdInput = nullInput;
            startup.hStdOutput = GetStdHandle(-11);
            startup.hStdError = GetStdHandle(-12);
            if (startup.hStdOutput == IntPtr.Zero || startup.hStdOutput == new IntPtr(-1) || startup.hStdError == IntPtr.Zero || startup.hStdError == new IntPtr(-1)) return Failure("GetStdHandle");

            var commandLine = new StringBuilder(Quote(executable));
            foreach (string arg in args) commandLine.Append(' ').Append(Quote(arg ?? String.Empty));
            if (!CreateProcess(null, commandLine, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, Environment.CurrentDirectory, ref startup, out process)) return Failure("CreateProcess");
            processCreated = true;
            CloseHandle(nullInput);
            nullInput = IntPtr.Zero;
            if (!AssignProcessToJobObject(job, process.hProcess))
            {
                int error = Marshal.GetLastWin32Error();
                TerminateProcess(process.hProcess, 255);
                WaitForSingleObject(process.hProcess, 10000);
                Console.Error.WriteLine("Windows Job Object runner failed: AssignProcessToJobObject (Win32=" + error + ")");
                return 255;
            }

            Interlocked.Exchange(ref _cancelRequested, 0);
            var cancelReader = new Thread(() => {
                try
                {
                    string line;
                    while ((line = Console.In.ReadLine()) != null)
                    {
                        if (String.Equals(line, "START", StringComparison.Ordinal))
                        {
                            Interlocked.Exchange(ref _startRequested, 1);
                        }
                        else if (String.Equals(line, "CANCEL", StringComparison.Ordinal))
                        {
                            Interlocked.Exchange(ref _cancelRequested, 1);
                            return;
                        }
                    }
                    Interlocked.Exchange(ref _cancelRequested, 1);
                }
                catch { Interlocked.Exchange(ref _cancelRequested, 1); }
            });
            cancelReader.IsBackground = true;
            cancelReader.Start();

            // The parent starts its command deadline only after this marker. The target
            // is assigned to the Job but cannot execute until ResumeThread below.
            Console.Out.WriteLine("\u001eDSH_READY:" + readyToken + ":" + process.dwProcessId + "\u001f");
            Console.Out.Flush();
            for (int wait = 0; wait < 1200 && !StartRequested() && !CancelRequested(); wait++) Thread.Sleep(25);
            if (!StartRequested() || CancelRequested())
            {
                if (!TerminateJobObject(job, 1)) return Failure("TerminateJobObject(cancel-before-resume)");
                if (!WaitForAllProcesses(job, 10000)) return Failure("WaitForAllProcesses(cancel-before-resume)");
                WriteStopped(stoppedToken, -1, true);
                return CancelRequested() ? 0 : Failure("StartHandshakeTimeout");
            }
            if (ResumeThread(process.hThread) == 0xFFFFFFFF) return Failure("ResumeThread");

            bool cancelled = false;
            uint waitResult = WAIT_TIMEOUT;
            for (;;)
            {
                if (CancelRequested()) { cancelled = true; break; }
                waitResult = WaitForSingleObject(process.hProcess, 50);
                if (waitResult == WAIT_OBJECT_0) break;
                if (waitResult != WAIT_TIMEOUT) return Failure("WaitForSingleObject");
            }

            int commandExitCode;
            if (cancelled)
            {
                if (!TerminateJobObject(job, 1)) return Failure("TerminateJobObject(cancel)");
                if (WaitForSingleObject(process.hProcess, 10000) != WAIT_OBJECT_0) return Failure("WaitForProcess(cancel)");
                commandExitCode = -1;
            }
            else
            {
                // C#'s definite-assignment analysis does not infer that the loop
                // only breaks after WAIT_OBJECT_0. Initialize this value so the
                // PowerShell Add-Type compilation succeeds on Windows.
                uint exitCode = 0;
                // WaitForSingleObject 已确认进程退出；此时退出码恰好等于
                // STILL_ACTIVE(259) 也是合法的真实退出码，不能据此判失败。
                if (!GetExitCodeProcess(process.hProcess, out exitCode)) return Failure("GetExitCodeProcess");
                commandExitCode = unchecked((int)exitCode);
                // A normally exiting launcher can leave detached writers behind.
                if (!TerminateJobObject(job, 0)) return Failure("TerminateJobObject(normal-exit)");
            }

            if (!WaitForAllProcesses(job, 10000)) return Failure("WaitForAllProcesses");
            WriteStopped(stoppedToken, commandExitCode, cancelled);
            return 0;
        }
        finally
        {
            if (nullInput != IntPtr.Zero) CloseHandle(nullInput);
            if (processCreated)
            {
                if (process.hThread != IntPtr.Zero) CloseHandle(process.hThread);
                if (process.hProcess != IntPtr.Zero) CloseHandle(process.hProcess);
            }
            // If the helper is terminated or an error prevents confirmation, closing
            // the final Job handle still asks the kernel to kill all remaining members.
            CloseHandle(job);
        }
    }

    private static bool WaitForAllProcesses(IntPtr job, int timeoutMs)
    {
        int elapsed = 0;
        while (elapsed <= timeoutMs)
        {
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
            if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) return false;
            if (info.ActiveProcesses == 0) return true;
            Thread.Sleep(25);
            elapsed += 25;
        }
        return false;
    }

    private static void WriteStopped(string token, int exitCode, bool cancelled)
    {
        Console.Error.WriteLine("\u001eDSH_STOPPED:" + token + ":" + exitCode + ":" + (cancelled ? "1" : "0") + "\u001f");
        Console.Error.Flush();
    }
}
'@

	Add-Type -TypeDefinition $source -Language CSharp -ErrorAction Stop
	$arguments = @($request.args | ForEach-Object { [string]$_ })
	$code = [DshWindowsJobRunner]::Run([string]$request.command, [string[]]$arguments, [string]$request.readyToken, [string]$request.stoppedToken)
	exit $code
}
catch {
	[Console]::Error.WriteLine($_.Exception.ToString())
	exit 255
}
