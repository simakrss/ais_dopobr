Option Explicit
' Keep the BAT as the single entry point for installation checks and progress.
' The Windows GUI host creates its command interpreter hidden from the start.
Dim shell, fs, base, bat, suffix, env
Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
base = fs.GetBaseName(WScript.ScriptFullName)
suffix = InStrRev(base, " (")
If suffix > 1 Then base = Left(base, suffix - 1)
bat = fs.BuildPath(fs.GetParentFolderName(WScript.ScriptFullName), base & ".bat")
If Not fs.FileExists(bat) Then
  shell.Popup "File not found" & vbCrLf & bat, 0, "AIS", 16
  WScript.Quit 2
End If
Set env = shell.Environment("PROCESS")
env("AIS_LAUNCHER_WINDOWLESS") = "1"
env("AIS_GUI_BAT") = bat
shell.Run """%SystemRoot%\System32\cmd.exe"" /d /v:off /s /c """"%AIS_GUI_BAT%""""", 0, False
