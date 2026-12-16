; Extra registration so MarkDrawer also shows up in Explorer's "Open with" list
; when another editor already owns the .md default (Tauri's APP_ASSOCIATE only
; sets the default value). Choosing "MarkDrawer" there, or "Always use this
; app", routes the file to `MarkDrawer.exe "%1"` -- see src/launch.rs.
;
; The right-click verbs ("preview" / "source") are written by the app itself on
; startup (association::refresh) under
; Software\Classes\SystemFileAssociations\<ext>\shell\<verb> -- the class Explorer
; actually reads; .<ext>\shell is ignored. Labels stay owned by one place and
; this NSIS include stays ASCII-only (NSIS rejects non-ASCII text in an include
; without a BOM). Uninstall still removes both the current and the 0.10.x keys.

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\.md\OpenWithProgids" "MarkDrawer.Markdown" ""
  WriteRegStr SHCTX "Software\Classes\.markdown\OpenWithProgids" "MarkDrawer.Markdown" ""
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue SHCTX "Software\Classes\.md\OpenWithProgids" "MarkDrawer.Markdown"
  DeleteRegValue SHCTX "Software\Classes\.markdown\OpenWithProgids" "MarkDrawer.Markdown"
  DeleteRegValue SHCTX "Software\Classes\.md\OpenWithProgids" "MarkDrawer.Markdown.Source"
  DeleteRegValue SHCTX "Software\Classes\.markdown\OpenWithProgids" "MarkDrawer.Markdown.Source"
  DeleteRegKey SHCTX "Software\Classes\MarkDrawer.Markdown.Source"
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\.md\shell\MarkDrawerPreview"
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\.markdown\shell\MarkDrawerPreview"
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\.md\shell\MarkDrawerSource"
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\.markdown\shell\MarkDrawerSource"
  DeleteRegKey SHCTX "Software\Classes\.md\shell\MarkDrawerPreview"
  DeleteRegKey SHCTX "Software\Classes\.markdown\shell\MarkDrawerPreview"
  DeleteRegKey SHCTX "Software\Classes\.md\shell\MarkDrawerSource"
  DeleteRegKey SHCTX "Software\Classes\.markdown\shell\MarkDrawerSource"
!macroend
