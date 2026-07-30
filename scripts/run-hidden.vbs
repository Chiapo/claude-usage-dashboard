' Startet den uebergebenen Befehl ohne sichtbares Konsolenfenster.
' Die Aufgabenplanung allein reicht dafuer nicht: node.exe ist eine
' Konsolenanwendung und bekommt sonst ein Fenster, auch wenn die Aufgabe
' als "versteckt" markiert ist.
'
' Aufruf:  wscript.exe run-hidden.vbs <exe> [arg1] [arg2] ...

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

' 0 = verstecktes Fenster, False = nicht auf Beendigung warten
sh.Run cmd, 0, False
