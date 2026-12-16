// MARK#EZVE.COM
//! Native printing and PDF output.
//!
//! The print dialog renders its pages into a print-only root inside the app
//! webview, so the job can be handed to the WebView2 print API with an explicit
//! printer, paper size and copy count. That is the only way to honour the
//! printer chosen in our own dialog: `window.print()` always opens the system
//! dialog and lets the user pick again.
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrinterInfo {
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintersPayload {
    pub printers: Vec<PrinterInfo>,
    /// Name of the user's default printer, when Windows reports one.
    pub default: Option<String>,
    /// False on hosts that cannot enumerate printers (non-Windows builds).
    pub supported: bool,
}

/// Print job options. Paper dimensions are already oriented (landscape swaps
/// them on the frontend), and margins are handled by the print stylesheet, so
/// the WebView2 margins stay at zero.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintSettings {
    /// Windows printer name; empty means the system default.
    #[serde(default)]
    pub printer: String,
    pub paper_width_mm: f64,
    pub paper_height_mm: f64,
    #[serde(default)]
    pub landscape: bool,
    #[serde(default)]
    pub copies: i32,
    /// `default` | `none` | `long` | `short`
    #[serde(default)]
    pub duplex: String,
    /// `default` | `color` | `grayscale`
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub background: bool,
}

/// `succeeded` / `printerUnavailable` / `failed` (and `saved` for PDF output).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintOutcome {
    pub status: String,
    pub message: Option<String>,
}

impl PrintSettings {
    fn validated(mut self) -> AppResult<Self> {
        let sane = |value: f64| (10.0..=2000.0).contains(&value);
        if !sane(self.paper_width_mm) || !sane(self.paper_height_mm) {
            return Err(AppError::coded("print_paper_invalid", ""));
        }
        self.copies = self.copies.clamp(1, 99);
        if !matches!(self.duplex.as_str(), "default" | "none" | "long" | "short") {
            self.duplex = "default".into();
        }
        if !matches!(self.color.as_str(), "default" | "color" | "grayscale") {
            self.color = "default".into();
        }
        Ok(self)
    }

    /// Drops the options that only describe a physical print job.
    ///
    /// 「保存为 PDF…」 renders the same pages, so `Copies` would repeat the content
    /// inside one file, and a remembered printer that happens to be offline must
    /// not fail a file export. Geometry, orientation and backgrounds stay.
    fn for_pdf(mut self) -> Self {
        self.printer = String::new();
        self.copies = 1;
        self.duplex = "default".into();
        self
    }
}

#[tauri::command]
pub async fn list_printers() -> AppResult<PrintersPayload> {
    crate::commands::run_blocking(platform::list_printers).await
}

#[tauri::command]
pub async fn print_document(
    window: tauri::WebviewWindow,
    settings: PrintSettings,
) -> AppResult<PrintOutcome> {
    platform::print_document(window, settings.validated()?).await
}

/// Renders the print-only root of the webview to a real PDF and writes it
/// atomically. The frontend pre-selects pages, so the stream always contains
/// exactly what the dialog previews.
#[tauri::command]
pub async fn print_to_pdf(
    window: tauri::WebviewWindow,
    path: String,
    settings: PrintSettings,
) -> AppResult<()> {
    let target = PathBuf::from(&path);
    let extension = target
        .extension()
        .map(|value| value.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if extension != "pdf" {
        return Err(AppError::coded("print_extension_invalid", ""));
    }
    let bytes = platform::pdf_bytes(window, settings.validated()?.for_pdf()).await?;
    if bytes.is_empty() {
        return Err(AppError::coded("print_pdf_empty", ""));
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    crate::commands::write_atomic(&target, &bytes)?;
    Ok(())
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub fn list_printers() -> AppResult<PrintersPayload> {
        Ok(PrintersPayload {
            printers: Vec::new(),
            default: None,
            supported: false,
        })
    }

    pub async fn print_document(
        _window: tauri::WebviewWindow,
        _settings: PrintSettings,
    ) -> AppResult<PrintOutcome> {
        Err(AppError::coded("print_unsupported_platform", ""))
    }

    pub async fn pdf_bytes(
        _window: tauri::WebviewWindow,
        _settings: PrintSettings,
    ) -> AppResult<Vec<u8>> {
        Err(AppError::coded("pdf_unsupported_platform", ""))
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::sync::mpsc::{self, Sender};
    use std::time::Duration;
    use tauri::webview::PlatformWebview;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2PrintSettings, ICoreWebView2PrintSettings2,
        ICoreWebView2_16, COREWEBVIEW2_PRINT_COLOR_MODE_COLOR,
        COREWEBVIEW2_PRINT_COLOR_MODE_DEFAULT, COREWEBVIEW2_PRINT_COLOR_MODE_GRAYSCALE,
        COREWEBVIEW2_PRINT_DUPLEX_DEFAULT, COREWEBVIEW2_PRINT_DUPLEX_ONE_SIDED,
        COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_LONG_EDGE,
        COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_SHORT_EDGE, COREWEBVIEW2_PRINT_MEDIA_SIZE_CUSTOM,
        COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
        COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE, COREWEBVIEW2_PRINT_STATUS_SUCCEEDED,
    };
    use webview2_com::{PrintCompletedHandler, PrintToPdfStreamCompletedHandler};
    use windows::core::{Interface, HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Graphics::Printing::{
        EnumPrintersW, GetDefaultPrinterW, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL,
        PRINTER_INFO_4W,
    };
    use windows::Win32::System::Com::IStream;

    /// A stuck spooler must not leave the command pending forever; the dialog
    /// shows a failure and the print-only root is cleaned up by the frontend.
    const PRINT_TIMEOUT: Duration = Duration::from_secs(120);

    pub fn list_printers() -> AppResult<PrintersPayload> {
        let default = default_printer();
        let mut printers = enumerate_printers()
            .into_iter()
            .map(|name| PrinterInfo {
                is_default: default.as_deref() == Some(name.as_str()),
                name,
            })
            .collect::<Vec<_>>();
        printers.sort_by(|a, b| {
            b.is_default
                .cmp(&a.is_default)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(PrintersPayload {
            printers,
            default,
            supported: true,
        })
    }

    fn enumerate_printers() -> Vec<String> {
        let mut names = Vec::new();
        let flags = (PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS) as u32;
        unsafe {
            let mut needed = 0u32;
            let mut returned = 0u32;
            // The first call only reports the required buffer size.
            let _ = EnumPrintersW(flags, PCWSTR::null(), 4, None, &mut needed, &mut returned);
            if needed == 0 {
                return names;
            }
            let mut buffer = vec![0u8; needed as usize];
            let mut needed_again = needed;
            if EnumPrintersW(
                flags,
                PCWSTR::null(),
                4,
                Some(&mut buffer),
                &mut needed_again,
                &mut returned,
            )
            .is_err()
            {
                return names;
            }
            let stride = std::mem::size_of::<PRINTER_INFO_4W>();
            for index in 0..returned as usize {
                let offset = index * stride;
                if offset + stride > buffer.len() {
                    break;
                }
                let info =
                    std::ptr::read_unaligned(buffer.as_ptr().add(offset) as *const PRINTER_INFO_4W);
                if info.pPrinterName.is_null() {
                    continue;
                }
                if let Ok(name) = info.pPrinterName.to_string() {
                    if !name.is_empty() {
                        names.push(name);
                    }
                }
            }
        }
        names
    }

    fn default_printer() -> Option<String> {
        unsafe {
            let mut size = 0u32;
            let _ = GetDefaultPrinterW(None, &mut size);
            if size == 0 {
                return None;
            }
            let mut buffer = vec![0u16; size as usize];
            if !GetDefaultPrinterW(Some(PWSTR(buffer.as_mut_ptr())), &mut size).as_bool() {
                return None;
            }
            let length = buffer
                .iter()
                .position(|value| *value == 0)
                .unwrap_or(buffer.len());
            Some(String::from_utf16_lossy(&buffer[..length]))
        }
    }

    fn core_view(platform: &PlatformWebview) -> AppResult<ICoreWebView2_16> {
        let controller = platform.controller();
        let core = unsafe { controller.CoreWebView2() }
            .map_err(|error| AppError::coded("print_interface_unavailable", error))?;
        core.cast::<ICoreWebView2_16>()
            .map_err(|_| AppError::coded("print_webview_too_old", ""))
    }

    fn build_settings(
        platform: &PlatformWebview,
        settings: &PrintSettings,
    ) -> AppResult<ICoreWebView2PrintSettings> {
        let environment = platform.environment();
        let environment: ICoreWebView2Environment6 = environment
            .cast()
            .map_err(|_| AppError::coded("print_webview_settings_unsupported", ""))?;
        let base = unsafe { environment.CreatePrintSettings() }
            .map_err(|error| AppError::coded("print_settings_create_failed", error))?;
        let extended: ICoreWebView2PrintSettings2 = base
            .cast()
            .map_err(|_| AppError::coded("print_webview_printer_unsupported", ""))?;

        let duplex = match settings.duplex.as_str() {
            "none" => COREWEBVIEW2_PRINT_DUPLEX_ONE_SIDED,
            "long" => COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_LONG_EDGE,
            "short" => COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_SHORT_EDGE,
            _ => COREWEBVIEW2_PRINT_DUPLEX_DEFAULT,
        };
        let color = match settings.color.as_str() {
            "color" => COREWEBVIEW2_PRINT_COLOR_MODE_COLOR,
            "grayscale" => COREWEBVIEW2_PRINT_COLOR_MODE_GRAYSCALE,
            _ => COREWEBVIEW2_PRINT_COLOR_MODE_DEFAULT,
        };
        let orientation = if settings.landscape {
            COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE
        } else {
            COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT
        };

        let apply = || -> windows::core::Result<()> {
            unsafe {
                // `MediaSize` has only CUSTOM/DEFAULT, so the paper dimensions
                // travel as inches and the enum just says "look at them".
                extended.SetMediaSize(COREWEBVIEW2_PRINT_MEDIA_SIZE_CUSTOM)?;
                extended.SetPageWidth(settings.paper_width_mm / 25.4)?;
                extended.SetPageHeight(settings.paper_height_mm / 25.4)?;
                // The stylesheet owns the margins: it draws the page box and
                // pads it with the theme (or user) margin, so the printer
                // margins must stay at zero or the two would add up.
                extended.SetMarginTop(0.0)?;
                extended.SetMarginBottom(0.0)?;
                extended.SetMarginLeft(0.0)?;
                extended.SetMarginRight(0.0)?;
                extended.SetOrientation(orientation)?;
                extended.SetCopies(settings.copies)?;
                extended.SetDuplex(duplex)?;
                extended.SetColorMode(color)?;
                extended.SetShouldPrintBackgrounds(settings.background)?;
                // Our pages carry their own footer with the page number.
                extended.SetShouldPrintHeaderAndFooter(false)?;
                if !settings.printer.is_empty() {
                    extended.SetPrinterName(&HSTRING::from(settings.printer.as_str()))?;
                }
            }
            Ok(())
        };
        apply().map_err(|error| AppError::coded("print_settings_apply_failed", error))?;
        Ok(base)
    }

    fn wait_for<T: Send + 'static>(
        rx: mpsc::Receiver<AppResult<T>>,
        code: &'static str,
    ) -> AppResult<T> {
        rx.recv_timeout(PRINT_TIMEOUT)
            .map_err(|_| AppError::coded(code, ""))?
    }

    pub async fn print_document(
        window: tauri::WebviewWindow,
        settings: PrintSettings,
    ) -> AppResult<PrintOutcome> {
        crate::commands::run_blocking(move || {
            let (tx, rx) = mpsc::channel::<AppResult<PrintOutcome>>();
            let failed = tx.clone();
            window
                .with_webview(move |platform| {
                    if let Err(error) = start_print(&platform, &settings, tx) {
                        let _ = failed.send(Err(error));
                    }
                })
                .map_err(|error| AppError::coded("print_interface_unavailable", error))?;
            wait_for(rx, "print_timeout")
        })
        .await
    }

    fn start_print(
        platform: &PlatformWebview,
        settings: &PrintSettings,
        done: Sender<AppResult<PrintOutcome>>,
    ) -> AppResult<()> {
        let view = core_view(platform)?;
        let print_settings = build_settings(platform, settings)?;
        let handler = PrintCompletedHandler::create(Box::new(move |error, status| {
            let outcome = match error {
                Err(error) => Err(AppError::coded("print_failed", error)),
                Ok(()) if status == COREWEBVIEW2_PRINT_STATUS_SUCCEEDED => Ok(PrintOutcome {
                    status: "succeeded".into(),
                    message: None,
                }),
                Ok(()) if status == COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE => {
                    Ok(PrintOutcome {
                        status: "printerUnavailable".into(),
                        message: None,
                    })
                }
                Ok(()) => Ok(PrintOutcome {
                    status: "failed".into(),
                    message: None,
                }),
            };
            let _ = done.send(outcome);
            Ok(())
        }));
        unsafe { view.Print(&print_settings, &handler) }
            .map_err(|error| AppError::coded("print_submit_failed", error))
    }

    pub async fn pdf_bytes(
        window: tauri::WebviewWindow,
        settings: PrintSettings,
    ) -> AppResult<Vec<u8>> {
        crate::commands::run_blocking(move || {
            let (tx, rx) = mpsc::channel::<AppResult<Vec<u8>>>();
            let failed = tx.clone();
            window
                .with_webview(move |platform| {
                    if let Err(error) = start_pdf(&platform, &settings, tx) {
                        let _ = failed.send(Err(error));
                    }
                })
                .map_err(|error| AppError::coded("print_interface_unavailable", error))?;
            wait_for(rx, "pdf_timeout")
        })
        .await
    }

    fn start_pdf(
        platform: &PlatformWebview,
        settings: &PrintSettings,
        done: Sender<AppResult<Vec<u8>>>,
    ) -> AppResult<()> {
        let view = core_view(platform)?;
        let print_settings = build_settings(platform, settings)?;
        let handler = PrintToPdfStreamCompletedHandler::create(Box::new(move |error, stream| {
            let result = match (error, stream) {
                (Ok(()), Some(stream)) => read_stream(&stream),
                (Ok(()), None) => Err(AppError::coded("print_pdf_empty", "")),
                (Err(error), _) => Err(AppError::coded("pdf_failed", error)),
            };
            let _ = done.send(result);
            Ok(())
        }));
        unsafe { view.PrintToPdfStream(&print_settings, &handler) }
            .map_err(|error| AppError::coded("pdf_failed", error))
    }

    fn read_stream(stream: &IStream) -> AppResult<Vec<u8>> {
        let mut data = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let mut read = 0u32;
            unsafe {
                stream
                    .Read(
                        chunk.as_mut_ptr() as *mut core::ffi::c_void,
                        chunk.len() as u32,
                        Some(&mut read),
                    )
                    .ok()
            }
            .map_err(|error| AppError::coded("pdf_read_failed", error))?;
            if read == 0 {
                break;
            }
            data.extend_from_slice(&chunk[..read as usize]);
            // A runaway stream must not grow without bound in memory.
            if data.len() > 512 * 1024 * 1024 {
                return Err(AppError::coded("pdf_too_large", ""));
            }
        }
        Ok(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> PrintSettings {
        PrintSettings {
            printer: String::new(),
            paper_width_mm: 210.0,
            paper_height_mm: 297.0,
            landscape: false,
            copies: 0,
            duplex: "sideways".into(),
            color: "sepia".into(),
            background: false,
        }
    }

    #[test]
    fn copies_clamp_and_unknown_modes_fall_back() {
        let validated = settings().validated().unwrap();
        assert_eq!(validated.copies, 1);
        assert_eq!(validated.duplex, "default");
        assert_eq!(validated.color, "default");
    }

    #[test]
    fn pdf_keeps_geometry_but_drops_job_options() {
        let mut value = settings();
        value.printer = "Offline LaserJet".into();
        value.copies = 4;
        value.duplex = "long".into();
        value.color = "grayscale".into();
        value.background = true;
        value.landscape = true;
        let for_pdf = value.validated().unwrap().for_pdf();
        assert!(for_pdf.printer.is_empty(), "PDF must not name a printer");
        assert_eq!(for_pdf.copies, 1);
        assert_eq!(for_pdf.duplex, "default");
        // These do shape the file itself.
        assert_eq!(for_pdf.color, "grayscale");
        assert!(for_pdf.background);
        assert!(for_pdf.landscape);
        assert_eq!(
            (for_pdf.paper_width_mm, for_pdf.paper_height_mm),
            (210.0, 297.0)
        );
    }

    #[test]
    fn rejects_impossible_paper_sizes() {
        let mut value = settings();
        value.paper_width_mm = 0.0;
        assert!(value.validated().is_err());
        let mut value = settings();
        value.paper_height_mm = 5000.0;
        assert!(value.validated().is_err());
    }

    #[test]
    fn copies_are_capped_at_99() {
        let mut value = settings();
        value.copies = 500;
        assert_eq!(value.validated().unwrap().copies, 99);
    }
}
