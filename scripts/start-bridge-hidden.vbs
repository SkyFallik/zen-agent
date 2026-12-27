Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoRoot = fso.GetParentFolderName(scriptDir)
shell.CurrentDirectory = repoRoot

nodeBin = "node"
cfgPath = shell.ExpandEnvironmentStrings("%USERPROFILE%") & "\.zen-agent\bridge.json"
If fso.FileExists(cfgPath) Then
  On Error Resume Next
  Set ts = fso.OpenTextFile(cfgPath, 1, False)
  raw = ts.ReadAll
  ts.Close
  Set re = New RegExp
  re.Pattern = """nodePath""\s*:\s*""([^""]+)"""
  re.IgnoreCase = True
  Set matches = re.Execute(raw)
  If matches.Count > 0 Then
    candidate = Replace(matches(0).SubMatches(0), "\\", "\")
    If fso.FileExists(candidate) Then
      nodeBin = """" & candidate & """"
    End If
  End If
  On Error GoTo 0
End If

shell.Run nodeBin & " """ & repoRoot & "\dist\bridge\index.js"" --auto-exit", 0, False
