' Hidden-window process launcher for AO HarmonyOS Push Relay Sidecar.
' Launches Node.js with SW_HIDE (0) and waits for exit so Windows Task Scheduler
' tracks live running state and restarts on unexpected non-zero exit without
' showing any console window.
Option Explicit

Dim args, shell, i, cmd, exitCode
Set args = WScript.Arguments
If args.Count < 2 Then
  WScript.Quit 2
End If

Function QuoteArg(value)
  QuoteArg = """" & Replace(CStr(value), """", """""") & """"
End Function

cmd = QuoteArg(args(0))
For i = 1 To args.Count - 1
  cmd = cmd & " " & QuoteArg(args(i))
Next

Set shell = CreateObject("WScript.Shell")
exitCode = shell.Run(cmd, 0, True)
WScript.Quit exitCode
