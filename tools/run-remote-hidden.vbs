Option Explicit

' Windowless task action. Only fixed AImix scripts may be selected. Waiting is
' essential: Task Scheduler must receive the real Node exit code, not a launch
' acknowledgement. No PowerShell or command shell is used to start Node.
Dim files, shell, project, nodePath, action, target, result, command, errorNumber
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
If WScript.Arguments.Count <> 2 Then WScript.Quit 64

nodePath = WScript.Arguments(0)
action = WScript.Arguments(1)
project = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
If InStr(nodePath, Chr(34)) > 0 Or InStr(nodePath, vbCr) > 0 Or InStr(nodePath, vbLf) > 0 Then WScript.Quit 64
If LCase(files.GetFileName(nodePath)) <> "node.exe" Or Not files.FileExists(nodePath) Then WScript.Quit 66
If LCase(files.GetAbsolutePathName(nodePath)) <> LCase(nodePath) Then WScript.Quit 64

Select Case action
  Case "runtime"
    target = files.BuildPath(project, "tools\remote-runtime.cjs")
  Case "renew"
    target = files.BuildPath(project, "tools\renew-ip-certificate.cjs")
  Case Else
    WScript.Quit 64
End Select
If Not files.FileExists(target) Then WScript.Quit 66

shell.CurrentDirectory = project
command = Chr(34) & nodePath & Chr(34) & " " & Chr(34) & target & Chr(34)
On Error Resume Next
result = shell.Run(command, 0, True)
errorNumber = Err.Number
On Error GoTo 0
If errorNumber <> 0 Then WScript.Quit 70
WScript.Quit result
