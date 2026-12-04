Option Explicit

Dim shell, fso, baseDir, logFile, nodeBin, launchScript, cmd, exitCode
Dim envOverride, candidates, c, envProg, envLocal, envProg86, pathDirs, d, p, extraArgs, i, arg

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
logFile = fso.BuildPath(baseDir, "launcher-app.log")
launchScript = fso.BuildPath(baseDir, "launch.mjs")

nodeBin = ""

envOverride = Trim(shell.ExpandEnvironmentStrings("%ORCA_GLASS_NODE%"))
If envOverride <> "" And envOverride <> "%ORCA_GLASS_NODE%" Then
  If fso.FileExists(envOverride) Then
    nodeBin = envOverride
  End If
End If

If nodeBin = "" Then
  pathDirs = Split(shell.ExpandEnvironmentStrings("%PATH%"), ";")
  For Each d In pathDirs
    d = Trim(d)
    If d <> "" Then
      If Left(d, 1) = """" And Right(d, 1) = """" And Len(d) >= 2 Then
        d = Mid(d, 2, Len(d) - 2)
      End If
      p = fso.BuildPath(d, "node.exe")
      If fso.FileExists(p) Then
        nodeBin = p
        Exit For
      End If
    End If
  Next
End If

If nodeBin = "" Then
  envProg = shell.ExpandEnvironmentStrings("%ProgramFiles%")
  envLocal = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
  envProg86 = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%")
  candidates = Array( _
    envProg & "\nodejs\node.exe", _
    envLocal & "\Programs\nodejs\node.exe", _
    envProg86 & "\nodejs\node.exe" _
  )
  For Each c In candidates
    If Left(c, 1) <> "%" And Left(c, 1) <> "\" And fso.FileExists(c) Then
      nodeBin = c
      Exit For
    End If
  Next
End If

If nodeBin = "" Then
  MsgBox "Orca Glass failed to launch: node.exe was not found. Install Node.js, add it to PATH, or set ORCA_GLASS_NODE.", vbCritical, "Orca Glass"
  WScript.Quit 1
End If

extraArgs = ""
For i = 0 To WScript.Arguments.Count - 1
  arg = Replace(WScript.Arguments(i), """", "\""")
  extraArgs = extraArgs & " """ & arg & """"
Next

cmd = "cmd.exe /c """"" & nodeBin & """ """ & launchScript & """ --activate-if-running" & extraArgs & " > """ & logFile & """ 2>&1"""
exitCode = shell.Run(cmd, 0, True)

If exitCode <> 0 Then
  MsgBox "Orca Glass failed to launch (exit code " & exitCode & ")." & vbCrLf & "See " & logFile & " for details.", vbCritical, "Orca Glass"
  WScript.Quit exitCode
End If
