' Starts the given command without a visible console window.
' The Task Scheduler alone is not enough: node.exe is a console application
' and would get a window anyway, even when the task is marked as hidden.
'
'
' Usage:  wscript.exe run-hidden.vbs <exe> [arg1] [arg2] ...

Option Explicit

Dim sh, cmd, i
Set sh = CreateObject("WScript.Shell")

If WScript.Arguments.Count = 0 Then
  WScript.Quit 1
End If

cmd = ""
For i = 0 To WScript.Arguments.Count - 1
  If i > 0 Then cmd = cmd & " "
  cmd = cmd & """" & WScript.Arguments(i) & """"
Next

' 0 = hidden window, False = do not wait for completion
sh.Run cmd, 0, False
