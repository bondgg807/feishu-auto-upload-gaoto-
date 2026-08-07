' 飞书视频自动上传 - 启动器
' 双击启动，不会显示命令窗口

On Error Resume Next
Set fso = CreateObject("Scripting.FileSystemObject")
Set ws = CreateObject("WScript.Shell")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
exePath = appDir & "\node_modules\electron\dist\electron.exe"

If Not fso.FileExists(exePath) Then
    MsgBox "未找到程序文件:" & vbCrLf & exePath, 16, "启动失败"
    WScript.Quit 1
End If

ws.Run """" & exePath & """ """ & appDir & """", 1, False
If Err.Number <> 0 Then
    MsgBox "启动失败:" & vbCrLf & Err.Description, 16, "错误"
End If
