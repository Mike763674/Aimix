param(
  [Parameter(Mandatory = $true)][string]$PipeName,
  [Parameter(Mandatory = $true)][string]$StateDirectory
)
$ErrorActionPreference = 'Stop'
try {
  if ($PipeName -notmatch '^aimix-gateway-admin-[a-f0-9]{64}$') { throw 'Invalid pipe' }
  $stateItem = Get-Item -LiteralPath $StateDirectory
  if (-not $stateItem.PSIsContainer -or ($stateItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid directory' }
  $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $systemSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
  $networkSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-2')
  $directoryAcl = [Security.AccessControl.DirectorySecurity]::new()
  $directoryAcl.SetOwner($userSid)
  $directoryAcl.SetAccessRuleProtection($true, $false)
  $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $propagation = [Security.AccessControl.PropagationFlags]::None
  $directoryAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($networkSid, 'FullControl', $inherit, $propagation, 'Deny'))
  $directoryAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($userSid, 'FullControl', $inherit, $propagation, 'Allow'))
  $directoryAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($systemSid, 'FullControl', $inherit, $propagation, 'Allow'))
  Set-Acl -LiteralPath $StateDirectory -AclObject $directoryAcl

  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Collections.Concurrent;
using System.Threading;
using System.Threading.Tasks;

public static class AImixLocalAdminPipe {
  static readonly object OutputLock = new object();
  static readonly ConcurrentDictionary<int, NamedPipeServerStream> Pipes = new ConcurrentDictionary<int, NamedPipeServerStream>();
  static readonly ConcurrentDictionary<int, TaskCompletionSource<byte[]>> Replies = new ConcurrentDictionary<int, TaskCompletionSource<byte[]>>();
  static volatile bool stopping;
  static int nextId;
  static string pipeName;
  static PipeSecurity security;

  static NamedPipeServerStream Create() {
    return new NamedPipeServerStream(pipeName, PipeDirection.InOut, 8,
      PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 4096, 16384, security);
  }
  static async Task Handle(NamedPipeServerStream pipe, int id) {
    var bytes = new MemoryStream(); var buffer = new byte[512]; bool complete = false;
    while (!complete) {
      var reading = pipe.ReadAsync(buffer, 0, buffer.Length);
      if (await Task.WhenAny(reading, Task.Delay(5000)) != reading) return;
      int count = await reading;
      if (count == 0) return;
      for (int i = 0; i < count; i++) {
        if (buffer[i] == 10) { complete = true; break; }
        bytes.WriteByte(buffer[i]);
        if (bytes.Length > 4096) return;
      }
    }
    var result = new TaskCompletionSource<byte[]>(); Replies[id] = result;
    try {
      lock (OutputLock) { Console.WriteLine("REQUEST:" + id + ":" + Convert.ToBase64String(bytes.ToArray())); Console.Out.Flush(); }
      if (await Task.WhenAny(result.Task, Task.Delay(8000)) != result.Task) return;
      byte[] response = await result.Task;
      await pipe.WriteAsync(response, 0, response.Length);
      await pipe.WriteAsync(new byte[] { 10 }, 0, 1);
      await pipe.FlushAsync();
    } finally { TaskCompletionSource<byte[]> ignored; Replies.TryRemove(id, out ignored); }
  }
  static async Task Accept(NamedPipeServerStream first) {
    NamedPipeServerStream pipe = first;
    while (!stopping) {
      int id = Interlocked.Increment(ref nextId); Pipes[id] = pipe;
      try { await pipe.WaitForConnectionAsync(); if (!stopping) await Handle(pipe, id); }
      catch { /* Only the parent receives constant protocol errors. */ }
      finally { NamedPipeServerStream ignored; Pipes.TryRemove(id, out ignored); pipe.Dispose(); }
      if (stopping) break;
      try { pipe = Create(); } catch { break; }
    }
  }
  public static void Run(string name, string currentSid) {
    pipeName = name;
    security = new PipeSecurity();
    security.SetOwner(new SecurityIdentifier(currentSid));
    security.SetAccessRuleProtection(true, false);
    // Windows named pipes otherwise permit remote SMB clients. Deny NETWORK
    // even when that remote identity is the same Windows user.
    security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier("S-1-5-2"), PipeAccessRights.FullControl, AccessControlType.Deny));
    security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(currentSid), PipeAccessRights.FullControl, AccessControlType.Allow));
    security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier("S-1-5-18"), PipeAccessRights.FullControl, AccessControlType.Allow));
    var loops = new Task[4];
    try {
      for (int i = 0; i < loops.Length; i++) loops[i] = Accept(Create());
      var allExited = Task.WhenAll(loops);
      var reader = Task.Run(() => {
        string line;
        while (!stopping && (line = Console.ReadLine()) != null) {
          int split = line.IndexOf(':'); int id;
          if (split < 1 || line.Length > 32768 || !Int32.TryParse(line.Substring(0, split), out id)) continue;
          TaskCompletionSource<byte[]> reply;
          if (!Replies.TryGetValue(id, out reply)) continue;
          try { byte[] value = Convert.FromBase64String(line.Substring(split + 1)); if (value.Length <= 16384) reply.TrySetResult(value); }
          catch { }
        }
      });
      Console.WriteLine("READY"); Console.Out.Flush();
      Task.WhenAny(reader, allExited).GetAwaiter().GetResult();
    } finally {
      stopping = true;
      foreach (var entry in Pipes) entry.Value.Dispose();
      foreach (var entry in Replies) entry.Value.TrySetCanceled();
    }
  }
}
'@
  [AImixLocalAdminPipe]::Run($PipeName, $userSid.Value)
} catch {
  [Console]::Error.WriteLine('ADMIN_PIPE_FAILED')
  exit 1
}
