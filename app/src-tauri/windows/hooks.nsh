; EZGG Game Clipper installer hooks (Tauri NSIS)
; The background recorder keeps ezgg-recorder.exe locked, so stop it first.

!macro NSIS_HOOK_PREINSTALL
  nsExec::Exec 'taskkill /F /T /IM ezgg-recorder.exe'
  Pop $0
  nsExec::Exec 'taskkill /F /T /IM whisper-cli.exe'
  Pop $0
  Sleep 1000
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; start recording again right away (the app also starts it when opened)
  Exec '"$INSTDIR\ezgg-recorder.exe"'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::Exec 'taskkill /F /T /IM ezgg-recorder.exe'
  Pop $0
  nsExec::Exec 'taskkill /F /T /IM whisper-cli.exe'
  Pop $0
  Sleep 1000
  ; remove "start with Windows"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "EZGG Game Clipper"
!macroend
