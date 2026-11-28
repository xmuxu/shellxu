# ShellXu MCP client for Windows PowerShell 5.1 and PowerShell 7.
# Dot-source this file, then call Start-ShellXuMcp.
if (-not (Get-Variable -Name ShellXuMcpProcess -Scope Script -ErrorAction SilentlyContinue)) {
    $script:ShellXuMcpProcess = $null
    $script:ShellXuMcpStderr = $null
    $script:ShellXuMcpId = 0
}

function Stop-ShellXuMcp {
    if ($null -eq $script:ShellXuMcpProcess) { return }
    $process = $script:ShellXuMcpProcess
    $script:ShellXuMcpProcess = $null
    try {
        if (-not $process.HasExited) {
            $process.StandardInput.Close()
            if (-not $process.WaitForExit(1500)) {
                $process.Kill()
                [void]$process.WaitForExit(1500)
            }
        }
    } finally {
        $process.Dispose()
        $script:ShellXuMcpStderr = $null
    }
}

function Write-ShellXuMcpMessage {
    param([Parameter(Mandatory = $true)][hashtable]$Message)
    if ($null -eq $script:ShellXuMcpProcess -or $script:ShellXuMcpProcess.HasExited) {
        throw 'MCP 未启动，请先执行 Start-ShellXuMcp。'
    }
    $json = ConvertTo-Json -InputObject $Message -Depth 30 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json + "`n")
    $stream = $script:ShellXuMcpProcess.StandardInput.BaseStream
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()
}

function Invoke-ShellXuMcpRequest {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [hashtable]$Params = @{},
        [ValidateRange(1, 60)][int]$TimeoutSeconds = 30
    )
    $script:ShellXuMcpId++
    $requestId = $script:ShellXuMcpId
    Write-ShellXuMcpMessage @{ jsonrpc = '2.0'; id = $requestId; method = $Method; params = $Params }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $remaining = [int]($TimeoutSeconds * 1000 - $watch.ElapsedMilliseconds)
        if ($remaining -le 0) {
            Stop-ShellXuMcp
            throw 'MCP 响应超时，连接已关闭；请检查终端状态后再决定是否重试。'
        }
        $lineTask = $script:ShellXuMcpProcess.StandardOutput.ReadLineAsync()
        if (-not $lineTask.Wait($remaining)) {
            Stop-ShellXuMcp
            throw 'MCP 响应超时，连接已关闭；请检查终端状态后再决定是否重试。'
        }
        $line = $lineTask.Result
        if ($null -eq $line) {
            $detail = ''
            if ($null -ne $script:ShellXuMcpStderr -and $script:ShellXuMcpStderr.IsCompleted) {
                $detail = $script:ShellXuMcpStderr.Result
            }
            Stop-ShellXuMcp
            throw ("MCP 接入程序已退出。" + $detail)
        }
        $response = ConvertFrom-Json -InputObject $line
        if ($response.PSObject.Properties['method']) {
            if ($response.PSObject.Properties['id']) {
                Write-ShellXuMcpMessage @{
                    jsonrpc = '2.0'; id = $response.id
                    error = @{ code = -32601; message = 'Unsupported client method' }
                }
            }
            continue
        }
        if (-not $response.PSObject.Properties['id'] -or $response.id -ne $requestId) { continue }
        if ($response.PSObject.Properties['error']) { throw $response.error.message }
        return $response.result
    }
}

function Start-ShellXuMcp {
    param(
        [Parameter(Mandatory = $true)][string]$Directory,
        [string]$DataDirectory,
        [ValidatePattern('^[\p{L}\p{N} _.-]{1,80}$')][string]$ClientName = 'PowerShell-MCP'
    )
    Stop-ShellXuMcp
    $directoryPath = [IO.Path]::GetFullPath($Directory)
    $executable = Join-Path $directoryPath 'ShellXu.exe'
    $entry = Join-Path $directoryPath 'resources\app.asar\dist-electron\agent.cjs'
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
        throw ("找不到 ShellXu.exe，请检查 Directory：" + $directoryPath)
    }
    if ([string]::IsNullOrWhiteSpace($DataDirectory)) {
        $DataDirectory = Join-Path $directoryPath 'ShellXuData'
    }
    $dataPath = [IO.Path]::GetFullPath($DataDirectory)
    # Windows path names cannot contain quotes. Trim trailing separators so a
    # closing quote is not escaped by a trailing backslash in the native argv.
    if ($directoryPath.Contains('"') -or $dataPath.Contains('"')) { throw '目录不能含双引号。' }
    $dataArgument = $dataPath.TrimEnd([char]92)
    if ($dataArgument -match '^[A-Za-z]:$') { $dataArgument += '\.' }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $executable
    $info.Arguments = ('"{0}" --agent-mcp --agent-data-dir "{1}" --client-name "{2}"' -f $entry, $dataArgument, $ClientName)
    $info.WorkingDirectory = $directoryPath
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $utf8 = New-Object Text.UTF8Encoding($false)
    $info.StandardOutputEncoding = $utf8
    $info.StandardErrorEncoding = $utf8
    $info.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $info
    [void]$process.Start()
    $script:ShellXuMcpProcess = $process
    $script:ShellXuMcpStderr = $process.StandardError.ReadToEndAsync()
    $script:ShellXuMcpId = 0
    try {
        $result = Invoke-ShellXuMcpRequest -Method 'initialize' -Params @{
            protocolVersion = '2025-11-25'
            capabilities = @{}
            clientInfo = @{ name = $ClientName; version = '1.0.0' }
        }
        if ($result.protocolVersion -ne '2025-11-25') { throw 'MCP 协议版本不匹配。' }
        Write-ShellXuMcpMessage @{ jsonrpc = '2.0'; method = 'notifications/initialized' }
        return $result.serverInfo
    } catch {
        Stop-ShellXuMcp
        throw
    }
}

function Get-ShellXuMcpTools {
    $result = Invoke-ShellXuMcpRequest -Method 'tools/list'
    return $result.tools
}

function Invoke-ShellXuTool {
    param(
        [Parameter(Mandatory = $true)]
        [ValidateSet('list_sessions', 'acquire_session', 'renew_session', 'release_session', 'send_command', 'send_key', 'read_output')]
        [string]$Name,
        [hashtable]$Arguments = @{}
    )
    $result = Invoke-ShellXuMcpRequest -Method 'tools/call' -Params @{ name = $Name; arguments = $Arguments }
    $text = ($result.content | Where-Object { $_.type -eq 'text' } | ForEach-Object { $_.text }) -join "`n"
    if ($result.PSObject.Properties['isError'] -and $result.isError) { throw $text }
    $value = ConvertFrom-Json -InputObject $text
    if ($text.TrimStart().StartsWith('[')) {
        if ($null -eq $value) { $value = [object[]]@() }
        else { $value = [object[]]$value }
    }
    return ,$value
}

function Get-ShellXuSessions {
    Invoke-ShellXuTool -Name 'list_sessions'
}
