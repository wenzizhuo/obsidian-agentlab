' Hidden Windows launcher for AgentDesk v2 Remote MCP.
' Invoked via: wscript.exe //B //Nologo launch-remote-mcp.vbs --node <exe> --bin <desk.mjs> --host 127.0.0.1 --port 3848 --home <dataDir>
' Waits synchronously (WshShell.Run ..., 0, True) and propagates exit code so
' Windows Task Scheduler RestartCount / RestartInterval works without any console window.

Option Explicit

Function QuoteArg(val)
  QuoteArg = """" & Replace(CStr(val), """", "\""") & """"
End Function

Dim shell, i, arg, cmdArgs, nodeExe, binPath
Set shell = CreateObject("WScript.Shell")
nodeExe = "node.exe"
binPath = ""
cmdArgs = ""

i = 0
Do While i < WScript.Arguments.Count
  arg = WScript.Arguments(i)
  If arg = "--node" And i + 1 < WScript.Arguments.Count Then
    nodeExe = WScript.Arguments(i + 1)
    i = i + 2
  ElseIf arg = "--bin" And i + 1 < WScript.Arguments.Count Then
    binPath = WScript.Arguments(i + 1)
    i = i + 2
  Else
    If cmdArgs <> "" Then cmdArgs = cmdArgs & " "
    cmdArgs = cmdArgs & QuoteArg(arg)
    i = i + 1
  End If
Loop

If binPath = "" Then
  WScript.Quit(2)
End If

Dim fullCmd, exitCode
fullCmd = QuoteArg(nodeExe) & " " & QuoteArg(binPath) & " mcp"
If cmdArgs <> "" Then
  fullCmd = fullCmd & " " & cmdArgs
End If

Do
  exitCode = shell.Run(fullCmd, 0, True)
  If exitCode <> 75 Then Exit Do
  WScript.Sleep 300
Loop
WScript.Quit(exitCode)
