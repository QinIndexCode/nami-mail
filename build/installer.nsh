; Nami Mail NSIS lifecycle policy.
; electron-builder loads this include for both the installer and its generated
; uninstaller. Keep data deletion deliberately scoped to Electron's default
; per-user userData directory: %APPDATA%\Nami Mail.
;
; The installer UI is the stock assisted (MUI2) flow: the MUI welcome page
; (branded sidebar via MUI_WELCOMEFINISHPAGE_BITMAP = build/installerSidebar.bmp,
; a 164x314 BMP that matches MUI2's own layout), the MUI license and directory
; pages, instfiles, and the stock MUI finish page with its run checkbox.
; No custom page geometry and no WebView2 / HTML layer are involved — native
; pages keep startup instant and scale proportionally at every DPI setting.

!include "WordFunc.nsh"

; electron-builder's generic --delete-app-data handler also considers the npm
; package-name directory. Nami Mail deliberately has one production userData
; directory, so retain only APP_FILENAME ("Nami Mail") as its deletion target.
!ifdef APP_PACKAGE_NAME
  !undef APP_PACKAGE_NAME
!endif
!ifdef APP_PRODUCT_FILENAME
  !undef APP_PRODUCT_FILENAME
!endif

; The external CLI always re-enters the installed Electron application. Do not
; create a second runtime, Node-only launcher, or a separate user-data path.
; The helper preserves the existing Path registry value kind and avoids the
; NSIS string-length limit while removing only this exact installation path.
;
; The installer path is passed explicitly via -CliPath (instead of relying on
; inherited process env) because nsExec::ExecToLog sometimes resets the child
; environment block when the installation directory path contains spaces or
; when Windows Defender temporarily hooks PowerShell creation. PATH registration
; is best-effort: a failure must never Abort the installation — it only means
; the user's shell will not automatically resolve `namimail.cmd` from PATH.
!macro namiApplyCliPath ACTION
  File /oname=$PLUGINSDIR\namimail-path.ps1 "${BUILD_RESOURCES_DIR}\namimail-path.ps1"
  nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\namimail-path.ps1" -Action "${ACTION}" -CliPath "$INSTDIR"`
  Pop $R0
!macroend

!macro namiRegisterCliPath
  !insertmacro namiApplyCliPath "register"
  ${If} $R0 != "0"
    DetailPrint "Nami Mail CLI PATH registration skipped (non-fatal, exit=$R0). To enable the namimail command manually, add $INSTDIR to your user Path."
  ${EndIf}
!macroend

!macro namiUnregisterCliPath
  ; PATH cleanup is best-effort and must never fail the surrounding operation.
  ; Losing the namimail.cmd shell alias only means the user re-adds the path;
  ; it has no relation to whether the app can be updated/uninstalled. Making it
  ; fatal would make the old uninstaller exit non-zero during an in-place
  ; update (--updated), which electron-builder's uninstallOldVersion retries
  ; 5x and then aborts the whole install with the misleading "cannot be closed"
  ; prompt.
  !insertmacro namiApplyCliPath "unregister"
  ${If} $R0 != "0"
    DetailPrint "Nami Mail CLI PATH cleanup failed (non-fatal): $R0"
  ${EndIf}
!macroend

; Nami Mail stores one encrypted local profile per Windows user. Keep the
; assisted installer and directory picker, but skip the machine-wide choice so
; version checks and optional data removal always refer to that same user.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifndef BUILD_UNINSTALLER
Var /GLOBAL namiInstalledVersion
Var /GLOBAL namiVersionComparison

; Recovers any existing installation location from registry if INSTALL_REGISTRY_KEY
; does not yet have it or if it points to a non-existent path. This runs in preInit
; (the very first hook in .onInit before initMultiUser), so initMultiUser and
; setInstallModePerUser will properly detect hasPerUserInstallation = 1 and set
; INSTDIR to the true existing install location instead of falling back to C: default.
!macro namiRecoverExistingInstallLocation
  Push $0
  Push $1
  Push $2

  ; 1. If INSTALL_REGISTRY_KEY already has a valid directory that exists on disk, keep it
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} ${FileExists} "$0\*.*"
    StrCpy $INSTDIR "$0"
    Goto nami_recover_done
  ${EndIf}

  ; 2. Check HKCU UNINSTALL_REGISTRY_KEY InstallLocation
  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} ${FileExists} "$0\*.*"
    WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$0"
    StrCpy $INSTDIR "$0"
    Goto nami_recover_done
  ${EndIf}

  ; 3. Check HKCU UNINSTALL_REGISTRY_KEY UninstallString
  ; Typically: "D:\path\Uninstall Nami Mail.exe" /currentuser
  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  ${If} $0 != ""
    StrCpy $1 "$0" 1 0
    ${If} $1 == '"'
      StrCpy $0 "$0" "" 1
      ${WordFind} "$0" '"' "+1" $0
    ${Else}
      ${WordFind} "$0" " " "+1" $0
    ${EndIf}
    ${StdUtils.GetParentPath} $2 "$0"
    ${If} $2 != ""
    ${AndIf} ${FileExists} "$2\*.*"
      WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$2"
      StrCpy $INSTDIR "$2"
      Goto nami_recover_done
    ${EndIf}
  ${EndIf}

  ; 4. Check HKCU UNINSTALL_REGISTRY_KEY DisplayIcon
  ; Typically: "D:\path\Nami Mail.exe,0"
  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" "DisplayIcon"
  ${If} $0 != ""
    StrCpy $1 "$0" 1 0
    ${If} $1 == '"'
      StrCpy $0 "$0" "" 1
      ${WordFind} "$0" '"' "+1" $0
    ${Else}
      ${WordFind} "$0" "," "+1" $0
    ${EndIf}
    ${StdUtils.GetParentPath} $2 "$0"
    ${If} $2 != ""
    ${AndIf} ${FileExists} "$2\*.*"
      WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$2"
      StrCpy $INSTDIR "$2"
      Goto nami_recover_done
    ${EndIf}
  ${EndIf}

  !ifdef UNINSTALL_REGISTRY_KEY_2
    ; 5. Check HKCU UNINSTALL_REGISTRY_KEY_2 InstallLocation
    ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY_2}" "InstallLocation"
    ${If} $0 != ""
    ${AndIf} ${FileExists} "$0\*.*"
      WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$0"
      StrCpy $INSTDIR "$0"
      Goto nami_recover_done
    ${EndIf}

    ; 6. Check HKCU UNINSTALL_REGISTRY_KEY_2 UninstallString
    ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY_2}" "UninstallString"
    ${If} $0 != ""
      StrCpy $1 "$0" 1 0
      ${If} $1 == '"'
        StrCpy $0 "$0" "" 1
        ${WordFind} "$0" '"' "+1" $0
      ${Else}
        ${WordFind} "$0" " " "+1" $0
      ${EndIf}
      ${StdUtils.GetParentPath} $2 "$0"
      ${If} $2 != ""
      ${AndIf} ${FileExists} "$2\*.*"
        WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$2"
        StrCpy $INSTDIR "$2"
        Goto nami_recover_done
      ${EndIf}
    ${EndIf}
  !endif

  nami_recover_done:
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro preInit
  !insertmacro namiRecoverExistingInstallLocation
!macroend

!macro namiReadInstalledVersion ROOT_KEY OUTPUT
  StrCpy ${OUTPUT} ""
  ReadRegStr ${OUTPUT} ${ROOT_KEY} "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} ${OUTPUT} == ""
      ReadRegStr ${OUTPUT} ${ROOT_KEY} "${UNINSTALL_REGISTRY_KEY_2}" "DisplayVersion"
    ${EndIf}
  !endif
!macroend

!macro namiConsiderInstalledVersion CANDIDATE
  ${If} ${CANDIDATE} != ""
    ${If} $namiInstalledVersion == ""
      StrCpy $namiInstalledVersion ${CANDIDATE}
    ${Else}
      ${VersionCompare} "${CANDIDATE}" "$namiInstalledVersion" $namiVersionComparison
      ${If} $namiVersionComparison == "1"
        StrCpy $namiInstalledVersion ${CANDIDATE}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro namiFindCurrentUserInstalledVersion
  StrCpy $namiInstalledVersion ""
  !insertmacro namiReadInstalledVersion HKEY_CURRENT_USER $R0
  !insertmacro namiConsiderInstalledVersion $R0
!macroend

; Returns in $R0 "" when the directory stored in $INSTDIR is NOT reachable, or
; "1" when it (or a parent directory on an existing volume) is reachable as a
; directory. Also rejects an empty path or any path blocked by an existing
; regular file at an ancestor component. Uses kernel32::GetFileAttributesW on
; normalized drive roots ("E:\") so mounted empty volumes are recognized cleanly
; while missing drive letters or disappeared partitions are rejected accurately.
!macro namiCheckInstDirReachable
  Push $R1
  Push $R2
  Push $R3
  StrCpy $R0 "$INSTDIR"
  ${If} $R0 == ""
    Goto nami_reach_fail
  ${EndIf}
  nami_reach_up:
    StrLen $R2 $R0
    ${If} $R2 < 2
      Goto nami_reach_fail
    ${EndIf}
    ${If} $R2 > 3
      StrCpy $R3 $R0 1 -1
      ${If} $R3 == "\"
        StrCpy $R0 $R0 -1
        Goto nami_reach_up
      ${EndIf}
    ${EndIf}
    StrCpy $R3 "$R0"
    ${If} $R2 == 2
      StrCpy $R1 $R0 1 1
      ${If} $R1 == ":"
        StrCpy $R3 "$R0\"
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::GetFileAttributesW(w R3) i.R1'
    ${If} $R1 != -1
      IntOp $R1 $R1 & 0x10
      ${If} $R1 != 0
        Goto nami_reach_ok
      ${EndIf}
      ; An existing regular file blocks creating a child directory below it.
      Goto nami_reach_fail
    ${EndIf}
    ${If} $R2 <= 3
      Goto nami_reach_fail
    ${EndIf}
    ${StdUtils.GetParentPath} $R1 $R0
    ${If} $R1 == ""
    ${OrIf} $R1 == $R0
      Goto nami_reach_fail
    ${EndIf}
    StrCpy $R0 $R1
    Goto nami_reach_up
  nami_reach_fail:
    StrCpy $R0 ""
    Goto nami_reach_done
  nami_reach_ok:
    StrCpy $R0 "1"
  nami_reach_done:
  Pop $R3
  Pop $R2
  Pop $R1
!macroend

; initMultiUser runs before this hook. Reject machine-wide invocations and old
; machine-wide installs before the assisted page forces the current-user mode.
; Interactive installs explain the exact per-user version transition. Silent
; deployment stays idempotent, except for accidental downgrades.
!macro customInit
  ${GetParameters} $R0
  ${GetOptions} $R0 "/allusers" $R1
  ${IfNot} ${Errors}
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "Nami Mail 仅支持为当前 Windows 用户安装。请移除 /allusers 参数后重试。"
    ${EndIf}
    SetErrorLevel 4
    Quit
  ${EndIf}

  !insertmacro namiReadInstalledVersion HKEY_LOCAL_MACHINE $R2
  ${If} $R2 != ""
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "检测到旧的全用户 Nami Mail $R2。请先从 Windows 设置中卸载全用户版本，再重新运行此安装程序；现有邮箱数据不会被自动删除。"
    ${EndIf}
    SetErrorLevel 4
    Quit
  ${EndIf}

  ; initMultiUser has already copied the leftover registry InstallLocation into
  ; INSTDIR. If that path is now unreachable (deleted + drive repartitioned), the
  ; writes below would fail and block the install with raw errors. Fall back to
  ; the per-user default directory instead; InstallLocation is later refreshed to
  ; the new path on a successful install, so the stale entry stops mattering.
  !insertmacro namiCheckInstDirReachable
  ${If} $R0 == ""
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONINFORMATION "检测到上次安装目录不再可达（所在磁盘分区可能已变更或已被删除）。$\r$\n$\r$\n安装程序将改用到默认目录：$\r$\n$LocalAppData\Programs\${APP_FILENAME}"
    ${EndIf}
    StrCpy $INSTDIR "$LocalAppData\Programs\${APP_FILENAME}"
    StrCpy $perUserInstallationFolder ""
    StrCpy $hasPerUserInstallation "0"
    DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${EndIf}

  !insertmacro namiFindCurrentUserInstalledVersion
  ${If} $namiInstalledVersion == ""
    Goto nami_install_version_done
  ${EndIf}

  ${VersionCompare} "$namiInstalledVersion" "${VERSION}" $namiVersionComparison
  ${If} $namiVersionComparison == "0"
    ${IfNot} ${Silent}
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Nami Mail ${VERSION} 已安装。$\r$\n$\r$\n选择$\"是$\"重新安装此版本；选择$\"否$\"关闭安装程序并继续使用现有版本。" IDYES nami_install_version_done
      SetErrorLevel 0
      Quit
    ${EndIf}
  ${ElseIf} $namiVersionComparison == "2"
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONINFORMATION "已安装 Nami Mail $namiInstalledVersion。$\r$\n$\r$\n安装程序将升级到 ${VERSION}，并保留本地数据。"
    ${EndIf}
  ${Else}
    ${GetParameters} $R0
    ${GetOptions} $R0 "--nami-allow-downgrade" $R1
    ${If} ${Errors}
      ${If} ${Silent}
        SetErrorLevel 3
        Quit
      ${EndIf}
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "已安装较新的 Nami Mail $namiInstalledVersion。$\r$\n$\r$\n替换为旧版 ${VERSION} 可能移除新版程序文件，不建议继续。$\r$\n$\r$\n仍要降级吗？" IDYES nami_install_version_done
      SetErrorLevel 3
      Quit
    ${EndIf}
  ${EndIf}

  nami_install_version_done:
!macroend

!macro customInstall
  SetOutPath "$INSTDIR"
  File /oname=namimail.cmd "${BUILD_RESOURCES_DIR}\namimail.cmd"
  !insertmacro namiRegisterCliPath
  WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}" "InstallLocation" "$INSTDIR"
  !endif
!macroend

; Replaces electron-builder's default PowerShell-based app shutdown.
; Nami Mail hides to the system tray on window close (closeBehavior), so the
; default WM_CLOSE-only shutdown never exits the app and its surviving
; Electron renderer/GPU children make the default check report a still-running
; app. taskkill /T /F terminates the main process together with its whole
; process tree, so no orphan child process is left behind.
!macro customCheckAppRunning
  nami_check_app_loop:
  ; Only consider the current user's own app processes. A same-named process
  ; owned by another session/user (e.g. an elevated orphan, or an instance left
  ; by a different logged-on user) is not the per-user instance this installer
  ; must close, and this non-elevated installer cannot terminate one that runs
  ; at a higher integrity level anyway.
  nsExec::ExecToLog `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
  Pop $R0
  ${If} $R0 != 0
    Goto nami_check_app_done
  ${EndIf}

  ${IfNot} ${isUpdated}
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK nami_check_app_graceful
    Quit
  ${EndIf}

  nami_check_app_graceful:
  DetailPrint "$(appClosing)"

  ; Graceful close request (taskkill without /F posts WM_CLOSE). Log the output
  ; so a failure (access denied, not found, etc.) is recorded in the install
  ; log instead of being silently swallowed.
  nsExec::ExecToLog `"$CmdPath" /C taskkill /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
  ; Poll for a clean self-exit (up to 5s, 250ms steps) instead of a fixed
  ; Sleep: an app that exits quickly no longer pays the full wait.
  StrCpy $R1 0
  nami_wait_close:
    Sleep 250
    nsExec::ExecToLog `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    Pop $R0
    ${If} $R0 != 0
      Goto nami_check_app_done
    ${EndIf}
    IntOp $R1 $R1 + 1
    ${If} $R1 < 20
      Goto nami_wait_close
    ${EndIf}

  ; Force close the whole process tree so no orphan child process remains. If
  ; the target itself runs elevated while this installer is not, taskkill logs
  ; "ERROR: The process ... could not be terminated." (access denied) and the
  ; process survives; the logged message below is what makes that case visible.
  nsExec::ExecToLog `"$CmdPath" /C taskkill /T /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
  Sleep 500

  nsExec::ExecToLog `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
  Pop $R0
  ${If} $R0 == 0
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY nami_check_app_loop
    Quit
  ${EndIf}

  nami_check_app_done:
!macroend

; --- Pages (assisted installer only) ---
; customWelcomePage feeds the stock MUI2 pages: electron-builder already sets
; MUI_WELCOMEFINISHPAGE_BITMAP to build/installerSidebar.bmp (164x314), so the
; welcome page shows the branded sidebar at MUI2's own coordinates with zero
; custom geometry. customFinishPage is deliberately NOT defined: the stock
; template then inserts the MUI finish page with its run-after-install
; checkbox and the StdUtils launch function. The MUI_* defines must appear
; before the respective !insertmacro MUI_PAGE_* to take effect.
!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "欢迎使用 Nami Mail 安装向导"
  !define MUI_WELCOMEPAGE_TEXT "Nami Mail 是一款本地优先的多账户桌面邮件客户端。$\r$\n$\r$\n您的邮件数据、账户凭据与加密密钥只保存在本机，应用直连您的邮箱服务商，不经过任何第三方服务器。$\r$\n$\r$\n点击$\"下一步$\"继续。"
  !define MUI_PAGE_CUSTOMFUNCTION_PRE namiWelcomePre
  !insertmacro MUI_PAGE_WELCOME
  ; The license page is shown next. Both are skipped for silent installs and
  ; in-place updates (--updated keeps the previous directory choice directly).
  ; The directory page is inserted by electron-builder (allowToChangeInstallationDirectory)
  ; AFTER PAGE_INSTALL_MODE so that custom install paths chosen by the user are
  ; not reset by setInstallModePerUser.
  !define MUI_PAGE_CUSTOMFUNCTION_PRE namiLicensePre
  !insertmacro MUI_PAGE_LICENSE "${BUILD_RESOURCES_DIR}\..\LICENSE"

  Function namiWelcomePre
    ${If} ${Silent}
      Abort
    ${EndIf}
    ${If} ${isUpdated}
      Abort
    ${EndIf}
  FunctionEnd

  Function namiLicensePre
    ${If} ${Silent}
      Abort
    ${EndIf}
    ${If} ${isUpdated}
      Abort
    ${EndIf}
  FunctionEnd
!macroend

!endif

!ifdef BUILD_UNINSTALLER
  Var /GLOBAL namiDeleteDataRequested

  !macro customUnInit
    StrCpy $namiDeleteDataRequested "0"
    ${GetParameters} $R0
    ${GetOptions} $R0 "--nami-delete-data" $R1
    ${IfNot} ${Errors}
      StrCpy $namiDeleteDataRequested "1"
    ${EndIf}
  !macroend

  !macro namiDeleteCurrentUserData
    Push $R0
    SetShellVarContext current
    StrCpy $R0 "$APPDATA\${PRODUCT_FILENAME}"
    DetailPrint "正在删除 $R0 中的 Nami Mail 数据"
    ClearErrors
    RMDir /r "$R0"
    IfFileExists "$R0\*.*" 0 +2
      SetErrors
    ${If} ${Errors}
      DetailPrint "无法完整删除 Nami Mail 数据：$R0"
      ${IfNot} ${Silent}
        MessageBox MB_OK|MB_ICONEXCLAMATION "部分 Nami Mail 本地数据未能删除。请关闭仍在使用这些文件的程序，然后手动检查：$\r$\n$\r$\n$R0"
      ${EndIf}
      SetErrorLevel 5
    ${EndIf}
    Pop $R0
  !macroend

  ; During an in-place update electron-builder invokes the old uninstaller
  ; with --updated. Never show a prompt or remove user data on that path.
  !macro customUnInstall
    !insertmacro namiUnregisterCliPath

    ${If} ${isUpdated}
      Goto nami_uninstall_data_done
    ${EndIf}

    ${If} $namiDeleteDataRequested == "1"
      !insertmacro namiDeleteCurrentUserData
      Goto nami_uninstall_data_done
    ${EndIf}

    ${If} ${Silent}
      Goto nami_uninstall_data_done
    ${EndIf}

    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时永久删除当前 Windows 用户的 Nami Mail 本地数据？$\r$\n$\r$\n这只会删除 $APPDATA\${PRODUCT_FILENAME}，其中包括本地数据库、账户凭据、设置和加密密钥；不会删除邮箱服务商上的邮件。$\r$\n$\r$\n选择$\"否$\"可保留数据（推荐）。" IDYES nami_uninstall_delete_data
    Goto nami_uninstall_data_done

    nami_uninstall_delete_data:
      !insertmacro namiDeleteCurrentUserData
    nami_uninstall_data_done:
  !macroend
!endif
