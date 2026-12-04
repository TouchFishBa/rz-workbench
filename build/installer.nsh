!include nsDialogs.nsh
!define WORKBENCH_STORAGE_HELPER "${__FILEDIR__}\install-storage.ps1"

!macro RunWorkbenchStorage ACTION INSTALL_DIR PREVIOUS RESULT
  InitPluginsDir
  File /oname=$PLUGINSDIR\install-storage.ps1 "${WORKBENCH_STORAGE_HELPER}"
  Push $R8
  StrCpy $R8 ""
  ${If} "${PREVIOUS}" != ""
    StrCpy $R8 '-PreviousInstallDir "${PREVIOUS}"'
  ${EndIf}
  ClearErrors
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-storage.ps1" -Action ${ACTION} -InstallDir "${INSTALL_DIR}" $R8' ${RESULT}
  ${If} ${Errors}
    StrCpy ${RESULT} 1
  ${EndIf}
  Pop $R8
!macroend

!ifndef BUILD_UNINSTALLER
Var WorkbenchPreviousInstall
Var WorkbenchPreviousManagedInstall

!macro customHeader
  Function WorkbenchPreserveOldStorage
    ReadRegStr $WorkbenchPreviousInstall SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    StrCpy $WorkbenchPreviousManagedInstall $WorkbenchPreviousInstall
    ${If} $WorkbenchPreviousInstall == ""
      StrCpy $WorkbenchPreviousInstall "$INSTDIR"
    ${EndIf}
    ${If} $WorkbenchPreviousInstall == ""
      Return
    ${EndIf}
    ${If} ${FileExists} "$WorkbenchPreviousInstall\data\*.*"
    ${OrIf} ${FileExists} "$WorkbenchPreviousInstall\workbench.path.json"
      !insertmacro CHECK_APP_RUNNING
      !insertmacro RunWorkbenchStorage Preserve "$WorkbenchPreviousInstall" "" $R0
      ${If} $R0 != 0
        MessageBox MB_OK|MB_ICONSTOP "无法保留旧版工作台数据。安装已停止，请检查磁盘空间和目录权限。"
        SetErrorLevel 1
        Quit
      ${EndIf}
    ${EndIf}
  FunctionEnd
!macroend

!macro customInit
  Call WorkbenchPreserveOldStorage
!macroend

!macro customInstall
  FileOpen $R0 "$INSTDIR\.local-bench-installed" w
  FileWrite $R0 "1"
  FileClose $R0
  ${If} $WorkbenchPreviousManagedInstall != ""
  ${AndIf} $WorkbenchPreviousManagedInstall != $INSTDIR
    !insertmacro RunWorkbenchStorage Relocate "$INSTDIR" "$WorkbenchPreviousManagedInstall" $R0
    ${If} $R0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "原有本地数据已保留，无法将其复制到新安装位置。请检查 D 盘空间和存储目录权限。" /SD IDOK
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}
!macroend
!endif

!ifdef BUILD_UNINSTALLER
Var WorkbenchPurgeBox
Var WorkbenchPurgeState

!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_WELCOME
  UninstPage custom un.WorkbenchStoragePage un.WorkbenchStoragePageLeave

  Function un.WorkbenchStoragePage
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "工作台存储" "请选择卸载时是否同时删除本安装版管理的存储。"
    nsDialogs::Create 1018
    Pop $R0
    ${If} $R0 == error
      Abort
    ${EndIf}
    ${NSD_CreateCheckbox} 0 12u 100% 14u "同时删除此安装版的业务数据、授权、审计和恢复快照"
    Pop $WorkbenchPurgeBox
    ${If} $WorkbenchPurgeState == ${BST_CHECKED}
      ${NSD_Check} $WorkbenchPurgeBox
    ${EndIf}
    ${NSD_CreateLabel} 0 36u 100% 42u "默认保留数据，重新安装后仍可使用。自行指定的外部数据目录、其他安装的存储和登记的项目文件夹会保留。"
    Pop $R0
    nsDialogs::Show
  FunctionEnd

  Function un.WorkbenchStoragePageLeave
    ${NSD_GetState} $WorkbenchPurgeBox $WorkbenchPurgeState
  FunctionEnd
!macroend

!macro customUnInstall
  ${If} $WorkbenchPurgeState == ${BST_CHECKED}
  ${AndIfNot} ${isUpdated}
  ${AndIfNot} ${Silent}
    !insertmacro RunWorkbenchStorage Purge "$INSTDIR" "" $R0
    ${If} $R0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "软件已卸载，工作台存储未能完全删除。请检查存储目录权限或是否正在使用。"
    ${EndIf}
  ${EndIf}
!macroend
!endif
