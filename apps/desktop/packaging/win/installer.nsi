; Per-user installer for Linger on Windows. package.py passes VERSION,
; NUMERIC_VERSION (VERSION without a prerelease suffix, for the X.X.X.X field),
; STAGE (the app folder) and OUTPUT. No administrator rights are needed. There is
; no folder page: the uninstaller removes all of the folder. An install goes where
; the last one went, else to the default folder, unless /D= names another.
Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef PRODUCT_NAME
  !define PRODUCT_NAME "Linger"
!endif
!ifndef INSTALL_DIR_NAME
  !define INSTALL_DIR_NAME "Linger"
!endif
!ifndef UNINSTALL_KEY
  !define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Linger"
!endif
!ifndef SHORTCUT_NAME
  !define SHORTCUT_NAME "Linger.lnk"
!endif
!ifndef APP_ID
  !define APP_ID "com.simplexai.linger.desktop.preview"
!endif
!ifndef ALLOW_LEGACY_MIGRATION
  !define ALLOW_LEGACY_MIGRATION 1
!endif

Name "${PRODUCT_NAME}"
Caption "$(SETUP_CAPTION)"
BrandingText "${PRODUCT_NAME} ${VERSION}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${INSTALL_DIR_NAME}"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
; Where installs from before the rename put the app, and the app id they
; named "Open at login" after. Only the stable upgrade below reads them.
!define LEGACY_INSTDIR "$LOCALAPPDATA\Programs\Simplex"
!define LEGACY_APP_ID "ai.simplex.desktop.preview"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
RequestExecutionLevel user
; Use zlib without datablock deduplication: single-threaded LZMA spends
; minutes re-compressing bundled archives, and datablock optimization scans
; quadratically across the thousands of files in computer-tools.
SetCompressor zlib
SetDatablockOptimize off

VIProductVersion "${NUMERIC_VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey "FileDescription" "${PRODUCT_NAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "Linger"
VIAddVersionKey "LegalCopyright" "Linger"

!define MUI_ICON "${STAGE}\resources\linger.ico"
!define MUI_UNICON "${STAGE}\resources\linger.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "linger-nsis-sidebar-164x314.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH "AspectFitHeight"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "linger-nsis-header-150x57.bmp"
!define MUI_HEADERIMAGE_BITMAP_STRETCH "AspectFitHeight"
; The app's self-update runs this setup with /update /relaunch after it quit
; (updater.ts): the progress page alone, which closes when done (the finish
; page's MUI sets SetAutoClose true), then Linger starts. Unlike /S, the
; questions below stay visible. /S still installs without any window.
Var Updating
Var Relaunch
; Set when an update's fast-path wait expires or the user clicks Retry: forces
; the full --stop even during /update.
Var ForceFullStop
; Set once the install starts replacing files: the earlier app can no longer
; start after a failure.
Var Replacing
; Detected in .onInit from existing binaries and Uninstall DisplayVersion:
; "fresh", "upgrade", or "reinstall".
Var InstallMode
Var InstalledVersion

!define MUI_WELCOMEPAGE_TITLE ""
!define MUI_WELCOMEPAGE_TEXT ""
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipWhenUpdating
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowWelcome
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowProgress
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE ""
!define MUI_FINISHPAGE_TEXT "$(FINISH_TEXT)"
!define MUI_FINISHPAGE_RUN "$INSTDIR\Linger.exe"
!define MUI_FINISHPAGE_RUN_TEXT "$(FINISH_RUN_TEXT)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipWhenUpdating
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowFinish
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString SETUP_CAPTION ${LANG_ENGLISH} "${PRODUCT_NAME} ${VERSION} Setup"
LangString WELCOME_TITLE_FRESH ${LANG_ENGLISH} "Install ${PRODUCT_NAME} ${VERSION}"
LangString WELCOME_TEXT_FRESH ${LANG_ENGLISH} "${PRODUCT_NAME} will be installed for your user account. No administrator rights required.$\r$\n$\r$\nInstall location:$\r$\n$INSTDIR$\r$\n$\r$\nClick Install to continue, or Cancel to exit."
LangString WELCOME_BTN_FRESH ${LANG_ENGLISH} "&Install"
LangString WELCOME_TITLE_UPGRADE ${LANG_ENGLISH} "Update ${PRODUCT_NAME} to ${VERSION}"
LangString WELCOME_TEXT_UPGRADE ${LANG_ENGLISH} "${PRODUCT_NAME} $InstalledVersion is already installed. Continuing will close the running app and update it while keeping all local chats, files, and settings.$\r$\n$\r$\nInstall location:$\r$\n$INSTDIR$\r$\n$\r$\nClick Update to continue, or Cancel to exit."
LangString WELCOME_TEXT_UPGRADE_UNKNOWN ${LANG_ENGLISH} "An existing installation of ${PRODUCT_NAME} was detected. Continuing will close the running app and update it while keeping all local chats, files, and settings.$\r$\n$\r$\nInstall location:$\r$\n$INSTDIR$\r$\n$\r$\nClick Update to continue, or Cancel to exit."
LangString WELCOME_BTN_UPGRADE ${LANG_ENGLISH} "&Update"
LangString WELCOME_TITLE_REINSTALL ${LANG_ENGLISH} "Reinstall ${PRODUCT_NAME} ${VERSION}"
LangString WELCOME_TEXT_REINSTALL ${LANG_ENGLISH} "${PRODUCT_NAME} ${VERSION} is already installed. Continuing will close the running app and reinstall program files while keeping all local chats, files, and settings.$\r$\n$\r$\nInstall location:$\r$\n$INSTDIR$\r$\n$\r$\nClick Reinstall to continue, or Cancel to exit."
LangString WELCOME_BTN_REINSTALL ${LANG_ENGLISH} "&Reinstall"
LangString PROGRESS_TITLE_FRESH ${LANG_ENGLISH} "Installing ${PRODUCT_NAME}"
LangString PROGRESS_SUB_FRESH ${LANG_ENGLISH} "Please wait while ${PRODUCT_NAME} ${VERSION} is being installed..."
LangString PROGRESS_TITLE_UPDATING ${LANG_ENGLISH} "Updating ${PRODUCT_NAME}"
LangString PROGRESS_SUB_UPDATING ${LANG_ENGLISH} "Updating ${PRODUCT_NAME} to ${VERSION}..."
LangString PROGRESS_SUB_UPGRADING ${LANG_ENGLISH} "Please wait while ${PRODUCT_NAME} updates to ${VERSION}..."
LangString PROGRESS_TITLE_REINSTALL ${LANG_ENGLISH} "Reinstalling ${PRODUCT_NAME}"
LangString PROGRESS_SUB_REINSTALL ${LANG_ENGLISH} "Please wait while ${PRODUCT_NAME} ${VERSION} is being reinstalled..."
LangString FINISH_TITLE_FRESH ${LANG_ENGLISH} "${PRODUCT_NAME} ${VERSION} is installed"
LangString FINISH_TITLE_UPGRADE ${LANG_ENGLISH} "${PRODUCT_NAME} updated to ${VERSION}"
LangString FINISH_TITLE_REINSTALL ${LANG_ENGLISH} "${PRODUCT_NAME} ${VERSION} is reinstalled"
LangString FINISH_TEXT ${LANG_ENGLISH} "${PRODUCT_NAME} is ready on your computer. Click Finish to close Setup."
LangString FINISH_RUN_TEXT ${LANG_ENGLISH} "Launch ${PRODUCT_NAME}"
!include "win-installer-zh-CN.nsh"

Function .onInit
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/update" $1
  IfErrors +2
  StrCpy $Updating 1
  ClearErrors
  ${GetOptions} $0 "/relaunch" $1
  IfErrors +2
  StrCpy $Relaunch 1

  StrCpy $InstallMode "fresh"
  StrCpy $InstalledVersion ""
  IfFileExists "$INSTDIR\Linger.exe" detect_current
!if ${ALLOW_LEGACY_MIGRATION} != 0
  IfFileExists "${LEGACY_INSTDIR}\Linger.exe" detect_legacy
!endif
  Goto init_done

  detect_current:
  ClearErrors
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  IfErrors mark_upgrade_unknown
  StrCmp $0 "$INSTDIR" 0 mark_upgrade_unknown
  ClearErrors
  ReadRegStr $InstalledVersion HKCU "${UNINSTALL_KEY}" "DisplayVersion"
  IfErrors mark_upgrade_unknown
  StrCmp $InstalledVersion "" mark_upgrade_unknown
  StrCmp $InstalledVersion "${VERSION}" mark_reinstall
  StrCpy $InstallMode "upgrade"
  Goto init_done

  mark_reinstall:
  StrCpy $InstallMode "reinstall"
  Goto init_done

!if ${ALLOW_LEGACY_MIGRATION} != 0
  detect_legacy:
!endif
  mark_upgrade_unknown:
  StrCpy $InstalledVersion ""
  StrCpy $InstallMode "upgrade"

  init_done:
FunctionEnd

Function ShowWelcome
  GetDlgItem $0 $HWNDPARENT 1
  StrCmp $InstallMode "reinstall" mode_reinstall
  StrCmp $InstallMode "upgrade" mode_upgrade

  SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_FRESH)"
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_FRESH)"
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_FRESH)"
  Goto done

  mode_upgrade:
  SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_UPGRADE)"
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_UPGRADE)"
  StrCmp $InstalledVersion "" upgrade_unknown
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_UPGRADE)"
  Goto done

  upgrade_unknown:
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_UPGRADE_UNKNOWN)"
  Goto done

  mode_reinstall:
  SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:$(WELCOME_TITLE_REINSTALL)"
  SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:$(WELCOME_TEXT_REINSTALL)"
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(WELCOME_BTN_REINSTALL)"

  done:
FunctionEnd

Function ShowProgress
  StrCmp $Updating 1 0 check_mode
  !insertmacro MUI_HEADER_TEXT "$(PROGRESS_TITLE_UPDATING)" "$(PROGRESS_SUB_UPDATING)"
  Goto done

  check_mode:
  StrCmp $InstallMode "reinstall" mode_reinstall
  StrCmp $InstallMode "upgrade" mode_upgrade
  !insertmacro MUI_HEADER_TEXT "$(PROGRESS_TITLE_FRESH)" "$(PROGRESS_SUB_FRESH)"
  Goto done

  mode_upgrade:
  !insertmacro MUI_HEADER_TEXT "$(PROGRESS_TITLE_UPDATING)" "$(PROGRESS_SUB_UPGRADING)"
  Goto done

  mode_reinstall:
  !insertmacro MUI_HEADER_TEXT "$(PROGRESS_TITLE_REINSTALL)" "$(PROGRESS_SUB_REINSTALL)"

  done:
FunctionEnd

Function ShowFinish
  StrCmp $InstallMode "reinstall" mode_reinstall
  StrCmp $InstallMode "upgrade" mode_upgrade
  SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$(FINISH_TITLE_FRESH)"
  Goto done

  mode_upgrade:
  SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$(FINISH_TITLE_UPGRADE)"
  Goto done

  mode_reinstall:
  SendMessage $mui.FinishPage.Title ${WM_SETTEXT} 0 "STR:$(FINISH_TITLE_REINSTALL)"

  done:
FunctionEnd

Function SkipWhenUpdating
  StrCmp $Updating 1 0 +2
  Abort
FunctionEnd

; A running Linger or bundled Computer helper holds its files open. Probe
; helpers non-destructively (append-mode open fails on running images without
; deleting them) before deleting Linger.exe, so canceling never breaks an
; existing install and Linger.exe stays available for fallback --stop.
!define CUA_DRIVER_EXE "$INSTDIR\resources\cli\computer-tools\cua\cua-driver.exe"
!define COMPUTER_DAEMON_EXE "$INSTDIR\resources\computer\linger-computer-daemon.exe"

!macro CLOSE_LINGER UN
Function ${UN}CloseLinger
  retry:
  ClearErrors
  IfFileExists "${CUA_DRIVER_EXE}" 0 +4
  FileOpen $3 "${CUA_DRIVER_EXE}" a
  IfErrors locked
  FileClose $3
  IfFileExists "${COMPUTER_DAEMON_EXE}" 0 +4
  FileOpen $3 "${COMPUTER_DAEMON_EXE}" a
  IfErrors locked
  FileClose $3
  IfFileExists "$INSTDIR\Linger.exe" 0 done
  Delete "$INSTDIR\Linger.exe"
  IfErrors 0 done
  locked:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${PRODUCT_NAME} is running. Quit it from its icon in the notification area, then select Retry." IDRETRY again
  Abort
  again:
!if "${UN}" == ""
  StrCpy $ForceFullStop 1
!endif
  Call ${UN}StopLinger
  Goto retry
  done:
FunctionEnd
!macroend
!insertmacro CLOSE_LINGER ""
!insertmacro CLOSE_LINGER "un."

!if ${ALLOW_LEGACY_MIGRATION} != 0
; An install from before the rename lives in another folder: close it and
; remove that folder (the app's data is elsewhere), and carry "Open at login"
; over to the new app id and folder.
Function RemoveLegacyInstall
  retry:
  ClearErrors
  IfFileExists "${LEGACY_INSTDIR}\Linger.exe" 0 removed
  Delete "${LEGACY_INSTDIR}\Linger.exe"
  IfErrors 0 removed
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${PRODUCT_NAME} is running. Quit it from its icon in the notification area, then select Retry." IDRETRY retry
  Abort
  removed:
  RMDir /r "${LEGACY_INSTDIR}"
  ClearErrors
  ReadRegStr $0 HKCU "${RUN_KEY}" "${LEGACY_APP_ID}"
  IfErrors done
  WriteRegStr HKCU "${RUN_KEY}" "${APP_ID}" '"$INSTDIR\Linger.exe" --background'
  DeleteRegValue HKCU "${RUN_KEY}" "${LEGACY_APP_ID}"
  done:
FunctionEnd
!endif

; Uninstalling, and manual installs over an earlier release, stop what Linger
; runs so nothing keeps running or holds a file: a running Linger quits
; (index.ts), then an installer script, run by the app's own Node, stops the
; installation manager and the services of the local installation (TeamHub,
; web, node-services, LiveKit, PostgreSQL). Self-updates (/update) skip that
; initial --stop after --quit so warm external-Node services stay up for the
; new version's in-place resume; if Linger.exe is still locked after waiting
; (such as upgrading from an earlier release whose services ran on Linger.exe),
; StopLinger falls back once to --stop before CloseLinger prompts, and Retry
; always forces --stop. The script ends on its own after a time limit. An
; install goes on whatever it reports, and Linger starts the services again.
; An uninstall that cannot stop them asks to retry; cancelled (or silent), it
; fails with exit code 1 and removes nothing, so it can be run again. Data
; stays either way.
!define INSTALLER_SCRIPT "$INSTDIR\resources\app\dist\installer\installer.js"
; Written by every install since --quit and --stop: an earlier Linger.exe
; starts on --quit instead of quitting, and its script has no --stop.
!define STOP_MARKER "$INSTDIR\resources\stops-services"
; $R0 is the installer script that stops the services.
!macro STOP_LINGER UN
Function ${UN}StopLinger
!if "${UN}" == ""
  StrCpy $2 0
!endif
  IfFileExists "$INSTDIR\Linger.exe" 0 done
  IfFileExists "${STOP_MARKER}" 0 stop
  ; Without a running Linger this exits at once. `--keep-services` keeps
  ; `/update` services warm and avoids racing setup/uninstaller `--stop`;
  ; earlier releases without `--keep-services` still match `--quit`.
  ExecWait '"$INSTDIR\Linger.exe" --quit --keep-services'
!if "${UN}" == ""
  StrCmp $Updating 1 0 stop
  StrCmp $ForceFullStop 1 stop 0
  StrCpy $2 1
  DetailPrint "Waiting for ${PRODUCT_NAME} to close before updating..."
  Goto wait_start
!endif
  stop:
  IfFileExists "$R0" 0 stopped
  DetailPrint "Stopping ${PRODUCT_NAME} on this computer..."
  ; Ignore any user-level LINGER_HOME override so setup/uninstall only stops
  ; this build flavor's own installation, never a sibling channel's services.
  System::Call 'Kernel32::SetEnvironmentVariable(t "LINGER_HOME", n)'
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")'
  nsExec::ExecToLog '"$INSTDIR\Linger.exe" "$R0" --instance desktop --stop'
  Pop $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", n)'
  StrCmp $0 "0" stopped
  DetailPrint "Some of ${PRODUCT_NAME}'s services may still be running."
!if "${UN}" == "un."
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${PRODUCT_NAME} couldn't stop all of its services. Close ${PRODUCT_NAME} and try again." /SD IDCANCEL IDRETRY stop
  SetErrorLevel 1
  Abort
!endif
  stopped:
  ; Only a release that was asked to quit is waited for; a running earlier
  ; one never exits on its own and CloseLinger asks at once.
  IfFileExists "${STOP_MARKER}" 0 done
!if "${UN}" == ""
  wait_start:
!endif
  ; The app takes a moment to quit; CloseLinger asks after that. Probe bundled
  ; helpers non-destructively first so Linger.exe and helpers stay intact if
  ; fallback --stop runs or the user cancels.
  StrCpy $1 0
  wait:
  ClearErrors
  IfFileExists "${CUA_DRIVER_EXE}" 0 +4
  FileOpen $3 "${CUA_DRIVER_EXE}" a
  IfErrors wait_locked
  FileClose $3
  IfFileExists "${COMPUTER_DAEMON_EXE}" 0 +4
  FileOpen $3 "${COMPUTER_DAEMON_EXE}" a
  IfErrors wait_locked
  FileClose $3
  Delete "$INSTDIR\Linger.exe"
  IfErrors 0 done
  wait_locked:
  IntOp $1 $1 + 1
!if "${UN}" == ""
  IntCmp $1 20 wait_expired
!else
  IntCmp $1 20 done
!endif
  Sleep 500
  Goto wait
!if "${UN}" == ""
  wait_expired:
  ; Self-update skipped the full stop so warm services stay up; if
  ; Linger.exe is still locked (for example upgrading from an earlier
  ; release whose services ran on Linger.exe), fall back once to the full
  ; stop before CloseLinger prompts the user.
  StrCmp $2 1 0 done
  StrCpy $2 0
  StrCpy $ForceFullStop 1
  DetailPrint "${PRODUCT_NAME} is still in use; stopping local services before updating..."
  Goto stop
!endif
  done:
FunctionEnd
!macroend
!insertmacro STOP_LINGER ""
!insertmacro STOP_LINGER "un."

; An earlier release's services are stopped by this release's script, run
; by that release's Linger.exe: an earlier script may not stop them (one
; before --stop has none; 0.1.2's left TeamHub, web and node-services
; running). A running app of a release without the marker is left to
; CloseLinger.
Function StopEarlierLinger
  IfFileExists "$INSTDIR\Linger.exe" 0 done
  InitPluginsDir
  File "/oname=$PLUGINSDIR\stop.mjs" "${STAGE}\resources\app\dist\installer\installer.js"
  ; The temporary script reads distribution.json beside itself. Use the
  ; installed release's pins, since those are the tools it started.
  IfFileExists "$INSTDIR\resources\app\dist\installer\distribution.json" 0 +2
  CopyFiles /SILENT "$INSTDIR\resources\app\dist\installer\distribution.json" "$PLUGINSDIR"
  StrCpy $R0 "$PLUGINSDIR\stop.mjs"
  Call StopLinger
  done:
FunctionEnd

Section "${PRODUCT_NAME}"
  SetOutPath "$INSTDIR"
  Call StopEarlierLinger
  Call CloseLinger
!if ${ALLOW_LEGACY_MIGRATION} != 0
  Call RemoveLegacyInstall
!endif
  ; An update replaces the whole app folder.
  StrCpy $Replacing 1
  RMDir /r "$INSTDIR\resources"
  ; Exclude pre-compressed archives from zlib compression so packaging and
  ; install avoid wasting CPU re-compressing and re-inflating them.
  File /r /x *.tar.gz /x *.tar.zst /x *.tgz /x *.zip "${STAGE}\*"
  SetOutPath "$INSTDIR"
  SetCompress off
  File /nonfatal /r "${STAGE}\*.tar.gz"
  File /nonfatal /r "${STAGE}\*.tar.zst"
  File /nonfatal /r "${STAGE}\*.tgz"
  File /nonfatal /r "${STAGE}\*.zip"
  SetCompress auto
  SetOutPath "$INSTDIR"
  FileOpen $0 "${STOP_MARKER}" w
  FileClose $0
  WriteUninstaller "$INSTDIR\Uninstall Linger.exe"
  ; The app writes its notification id into this shortcut (index.ts).
  CreateShortcut "$SMPROGRAMS\${SHORTCUT_NAME}" "$INSTDIR\Linger.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Linger"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\Linger.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall Linger.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

; Neither a silent install nor an update shows the finish page to start
; Linger from.
Function .onInstSuccess
  StrCmp $Relaunch 1 0 done
  Exec '"$INSTDIR\Linger.exe"'
  done:
FunctionEnd

; Runs after Cancel on a question, or Abort on a file that could not be
; written, once the person closes the window. An update that stopped before
; replacing files starts the earlier app again, which offers the update again;
; otherwise only this setup can bring Linger back.
Function .onInstFailed
  StrCmp $Updating 1 0 done
  StrCmp $Replacing 1 rerun
  IfFileExists "$INSTDIR\Linger.exe" 0 rerun
  MessageBox MB_OK|MB_ICONEXCLAMATION "${PRODUCT_NAME} was not updated. It will start again and offer the update again." /SD IDOK
  StrCmp $Relaunch 1 0 done
  Exec '"$INSTDIR\Linger.exe"'
  Goto done
  rerun:
  MessageBox MB_OK|MB_ICONEXCLAMATION "${PRODUCT_NAME} was not updated and cannot start until it is. Run this setup again to finish the update:$\r$\n$EXEPATH" /SD IDOK
  done:
FunctionEnd

Section "Uninstall"
  ; Settings, sign-in and logs stay in %APPDATA%, and the local installation
  ; home stays untouched with its data.
  StrCpy $R0 "${INSTALLER_SCRIPT}"
  Call un.StopLinger
  Call un.CloseLinger
  Delete "$SMPROGRAMS\${SHORTCUT_NAME}"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  ; "Open at login", named after the app id (index.ts).
  DeleteRegValue HKCU "${RUN_KEY}" "${APP_ID}"
SectionEnd
