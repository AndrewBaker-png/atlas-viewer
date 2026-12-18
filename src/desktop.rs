use anyhow::{Result, ensure};
use std::collections::HashMap;
use std::path::Path;
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    window::{Icon, WindowBuilder},
};
use wry::{NewWindowResponse, WebContext, WebViewBuilder};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR};
use windows_sys::Win32::UI::WindowsAndMessaging::{CreateIcon, DestroyIcon, HICON, ICON_SMALL, SendMessageW, WM_SETICON};

struct CaptionIcon(HICON);

impl Drop for CaptionIcon {
    fn drop(&mut self) {
        unsafe { DestroyIcon(self.0); }
    }
}

#[derive(Debug)]
enum Action {
    Drag,
    ReaderBusy(bool),
    WorksheetBusy(bool),
    OpenPdf(String),
    Editor(String, String, String),
}

fn shell_open(s: &std::ffi::OsStr) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let path: Vec<u16> = s.encode_wide().chain([0]).collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            std::ptr::null(),
            path.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    ensure!((result as usize) > 32, "Windows could not open this item");
    Ok(())
}
fn editor_action(message: &str) -> Option<Action> {
    let parts: Vec<_> = message.split(':').collect();
    let ["reader", kind, id, task] = parts.as_slice() else { return None };
    let valid = match *kind {
        "doc" => id.parse::<u64>().is_ok() && *task == "review",
        "map" => id.len() == 24 && id.bytes().all(|c| c.is_ascii_hexdigit()) && *task == "review",
        _ => false,
    };
    valid.then(|| Action::Editor(kind.to_string(), id.to_string(), task.to_string()))
}

pub fn show(url: &str, app: std::sync::Arc<crate::web::App>, cache: &Path) -> Result<()> {
    let event_loop = EventLoopBuilder::<Action>::with_user_event().build();
    let mark = image::load_from_memory_with_format(
        include_bytes!("../assets/atlas-icon.png"),
        image::ImageFormat::Png,
    )?
    .into_rgba8();
    let (width, height) = mark.dimensions();
    let icon = Icon::from_rgba(mark.into_raw(), width, height)?;
    let window = WindowBuilder::new()
        .with_title("Atlas Viewer")
        .with_taskbar_icon(Some(icon.clone()))
        .with_inner_size(LogicalSize::new(1340, 860))
        .with_min_inner_size(LogicalSize::new(640, 480))
        .build(&event_loop)?;
    // As in the Python build, every bit in the monochrome AND mask preserves
    // the caption background. The separate large icon still identifies Atlas.
    let small = unsafe {
        CreateIcon(std::ptr::null_mut(), 16, 16, 1, 32, [0xff; 32].as_ptr(), [0; 1024].as_ptr())
    };
    if small.is_null() { return Err(std::io::Error::last_os_error().into()); }
    let mut caption_icon = Some(CaptionIcon(small));
    unsafe { SendMessageW(window.hwnd() as _, WM_SETICON, ICON_SMALL as usize, small as isize); }
    // Windows uses BGR for the charcoal caption.
    for (attribute, color) in [(DWMWA_CAPTION_COLOR, 0x002f2925u32), (DWMWA_TEXT_COLOR, 0xffffff)] {
        unsafe {
            DwmSetWindowAttribute(window.hwnd() as _, attribute as u32,
                (&color as *const u32).cast(), std::mem::size_of_val(&color) as u32);
        }
    }
    let proxy = event_loop.create_proxy();
    let popup = proxy.clone();
    let main = url.to_owned();
    let base = url.to_owned();
    let local = url.to_owned();
    let mut context = WebContext::new(Some(cache.join("webview")));
    let web = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(url)
        .with_navigation_handler(move |uri| uri == "about:blank" || uri.starts_with(&base))
        .with_new_window_req_handler(move |uri, _| {
            if uri.starts_with(&local) {
                let _ = popup.send_event(Action::OpenPdf(uri));
                return NewWindowResponse::Deny;
            }
            if uri.starts_with("https://") {
                let _ = shell_open(uri.as_ref());
            }
            NewWindowResponse::Deny
        })
        .with_ipc_handler(move |req| {
            if req.uri().to_string().split(['?', '#']).next() != Some(main.as_str()) {
                return;
            }
            let action = match req.body().as_str() {
                "drag" => Action::Drag,
                "reader-busy" => Action::ReaderBusy(true),
                "reader-clean" => Action::ReaderBusy(false),
                "worksheet-busy" => Action::WorksheetBusy(true),
                "worksheet-clean" => Action::WorksheetBusy(false),
                message => match editor_action(message) {Some(action) => action, None => return},
            };
            let _ = proxy.send_event(action);
        })
        .build(&window)?;
    let main_id = window.id();
    let mut windows = HashMap::from([(main_id, (web, window))]);
    let mut reader_busy = false;
    let mut worksheet_busy = false;
    event_loop.run(move |event, target, control| {
        *control = ControlFlow::Wait;
        match event {
            Event::UserEvent(Action::ReaderBusy(value)) => reader_busy = value,
            Event::UserEvent(Action::WorksheetBusy(value)) => worksheet_busy = value,
            Event::UserEvent(Action::Drag) => {
                if let Some((_,window))=windows.get(&main_id){let _=window.drag_window();}
            }
            Event::UserEvent(Action::Editor(kind, id, task)) => {
                use std::os::windows::process::CommandExt;
                let launched = (|| -> Result<()> {
                    let (installed, database) = app.review_paths()?;
                    std::process::Command::new(crate::annotations::runtime("pythonw.exe")?)
                        .args(["-I","-B","-c",include_str!("reader_editor.py")])
                        .arg(installed).arg(database).args([kind,id,task])
                        .creation_flags(0x08000000).spawn()?;
                    Ok(())
                })();
                if launched.is_err() {
                    if let Some((web,_))=windows.get(&main_id) {
                        let _=web.evaluate_script("showError('The original Atlas editor could not start. Check the configured ArcGIS Python installation.')");
                    }
                }
            }
            Event::UserEvent(Action::OpenPdf(uri)) => {
                let mut create=|| -> Result<_> {
                    let companion=WindowBuilder::new().with_title("PDF · Atlas Viewer")
                        .with_window_icon(Some(icon.clone())).with_inner_size(LogicalSize::new(950,820)).build(target)?;
                    let pdf=WebViewBuilder::new_with_web_context(&mut context).with_url(&uri)
                        .with_navigation_handler({
                            let resource=uri.clone();
                            move |next|next=="about:blank" || next.split('#').next()==resource.split('#').next()
                        })
                        .with_new_window_req_handler(|_,_|NewWindowResponse::Deny)
                        .build(&companion)?;
                    Ok((pdf,companion))
                };
                match create() {
                    Ok((pdf,companion))=>{windows.insert(companion.id(),(pdf,companion));}
                    Err(_)=>{if let Some((web,_))=windows.get(&main_id){let _=web.evaluate_script("showError('The PDF window could not open. Use Download PDF to save the file.')");}}
                }
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, window_id, .. } => {
                if window_id == main_id && worksheet_busy {
                    if let Some((web,_))=windows.get(&main_id){
                        let _=web.evaluate_script("showWorksheetDrafts()");
                    }
                    return;
                }
                if window_id == main_id && reader_busy {
                    if let Some((web,_))=windows.get(&main_id){
                        let _=web.evaluate_script("showError('Save or discard your annotations and wait for any export to finish before closing Atlas.')");
                    }
                    return;
                }
                windows.remove(&window_id);
                if window_id == main_id { drop(caption_icon.take()); }
                if windows.is_empty(){*control=ControlFlow::Exit;}
            }
            _ => {}
        }
    })
}
