import { t } from '../shared/uiLanguage';
import { spawn } from 'node:child_process';

export interface CredentialVault {
  get(id: string): Promise<string | undefined>;
  set(id: string, secret: string): Promise<void>;
  delete(id: string): Promise<void>;
}

// Secrets travel through stdin/stdout pipes only, never command-line arguments or files.
const script = `
$ErrorActionPreference='Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$source=@'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ShellXuCredentials {
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct Credential {
  public UInt32 Flags; public UInt32 Type; public string TargetName; public string Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
  public UInt32 CredentialBlobSize; public IntPtr CredentialBlob; public UInt32 Persist; public UInt32 AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
 }
 [DllImport("advapi32.dll",EntryPoint="CredWriteW",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Write(ref Credential c, UInt32 flags);
 [DllImport("advapi32.dll",EntryPoint="CredReadW",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Read(string target,UInt32 type,UInt32 flags,out IntPtr ptr);
 [DllImport("advapi32.dll",EntryPoint="CredDeleteW",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool Delete(string target,UInt32 type,UInt32 flags);
 [DllImport("advapi32.dll")] static extern void CredFree(IntPtr ptr);
 public static void Save(string target,string value) {
  byte[] bytes=Encoding.Unicode.GetBytes(value); IntPtr blob=Marshal.AllocCoTaskMem(bytes.Length);
  try { Marshal.Copy(bytes,0,blob,bytes.Length); Credential c=new Credential(); c.Type=1; c.TargetName=target; c.UserName="ShellXu"; c.CredentialBlobSize=(UInt32)bytes.Length; c.CredentialBlob=blob; c.Persist=2;
   if(!Write(ref c,0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  } finally { for(int i=0;i<bytes.Length;i++) Marshal.WriteByte(blob,i,0); Marshal.FreeCoTaskMem(blob); Array.Clear(bytes,0,bytes.Length); }
 }
 public static string Load(string target) { IntPtr ptr; if(!Read(target,1,0,out ptr)) { int code=Marshal.GetLastWin32Error(); if(code==1168) return null; throw new System.ComponentModel.Win32Exception(code); }
  try { Credential c=(Credential)Marshal.PtrToStructure(ptr,typeof(Credential)); return Marshal.PtrToStringUni(c.CredentialBlob,(int)c.CredentialBlobSize/2); } finally { CredFree(ptr); }
 }
 public static void Remove(string target) { if(!Delete(target,1,0) && Marshal.GetLastWin32Error()!=1168) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
}
'@
Add-Type -TypeDefinition $source
$request=[Console]::In.ReadToEnd() | ConvertFrom-Json
$target='ShellXu/'+$request.id
$legacyTarget='ShellHub/'+$request.id
switch ($request.operation) {
 'get' { $value=[ShellXuCredentials]::Load($target); if($null -eq $value) { $value=[ShellXuCredentials]::Load($legacyTarget); if($null -ne $value) { [ShellXuCredentials]::Save($target,$value) } }; if($null -eq $value) { [Console]::Write('null') } else { [Console]::Write((ConvertTo-Json -InputObject $value -Compress)) } }
 'set' { [ShellXuCredentials]::Save($target,$request.secret); [Console]::Write('null') }
 'delete' { [ShellXuCredentials]::Remove($target); [ShellXuCredentials]::Remove($legacyTarget); [Console]::Write('null') }
}
`;
export class WindowsCredentialVault implements CredentialVault {
  constructor(private temporaryDirectory?: string) {}
  private async run(operation: string, id: string, secret?: string): Promise<string | undefined> {
    if (process.platform !== 'win32') throw new Error(t('凭据保存仅支持 Windows 凭据管理器'));
    return new Promise((resolve, reject) => {
      const executable =
        (process.env.SystemRoot || 'C:\\Windows') +
        '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      const child = spawn(
        executable,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: this.temporaryDirectory
            ? { ...process.env, TEMP: this.temporaryDirectory, TMP: this.temporaryDirectory }
            : process.env,
        },
      );
      let output = '';
      let failed = false;
      const timer = setTimeout(() => {
        failed = true;
        child.kill();
        reject(new Error(t('Windows 凭据管理器响应超时')));
      }, 15000);
      child.stdout.setEncoding('utf8').on('data', (d) => {
        output += d;
      });
      child.stderr.resume(); // Do not forward PowerShell diagnostics, which may contain request contents.
      child.stdin.on('error', () => {});
      child.on('error', () => {
        clearTimeout(timer);
        failed = true;
        reject(new Error(t('无法启动 Windows 凭据管理器')));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failed) return;
        if (code !== 0) return reject(new Error(t('Windows 凭据管理器操作失败，请检查系统权限')));
        try {
          resolve(JSON.parse(output.replace(/^\uFEFF/, '')) ?? undefined);
        } catch {
          reject(new Error(t('Windows 凭据管理器返回无效结果')));
        }
      });
      child.stdin.end(JSON.stringify({ operation, id, secret }));
    });
  }
  get(id: string) {
    return this.run('get', id);
  }
  async set(id: string, secret: string) {
    await this.run('set', id, secret);
  }
  async delete(id: string) {
    await this.run('delete', id);
  }
}
