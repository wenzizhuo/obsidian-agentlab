' Hidden Windows launcher for Deck Core Remote MCP.
' Invoked via: wscript.exe //B //Nologo launch-remote-mcp.vbs --node <exe> --bin <agentdeck.mjs> ...
' Waits synchronously (WshShell.Run ..., 0, True) and propagates exit code so
' Windows Task Scheduler RestartCount / RestartInterval works without any console window.

Option Explicit

Function QuoteArg(val)
  QuoteArg = """" & Replace(CStr(val), """", "\""") & """"
End Function

Dim shell, procEnv, userEnv, i, arg, cmdArgs
Set shell = CreateObject("WScript.Shell")
Set procEnv = shell.Environment("Process")
Set userEnv = shell.Environment("User")

Dim secret
secret = Trim(procEnv("AGENTDECK_REMOTE_SECRET"))
If secret = "" Then
  secret = Trim(userEnv("AGENTDECK_REMOTE_SECRET"))
  If secret <> "" Then
    procEnv("AGENTDECK_REMOTE_SECRET") = secret
  End If
End If

Dim nodeExe, binPath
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
fullCmd = QuoteArg(nodeExe) & " " & QuoteArg(binPath) & " remote-mcp"
If cmdArgs <> "" Then
  fullCmd = fullCmd & " " & cmdArgs
End If

exitCode = shell.Run(fullCmd, 0, True)
WScript.Quit(exitCode)
