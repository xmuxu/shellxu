use gpui_kit::{RenderImage, Window};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{ptr, sync::Arc};
use windows_sys::Win32::{
    Foundation::RECT, Graphics::Gdi::*, Storage::Xps::PrintWindow,
    UI::WindowsAndMessaging::GetClientRect,
};

// Sample only this application's client area once per dialog. Keep a small
// blurred texture, never a copy of the desktop or individual terminal lines.
pub fn capture(window: &Window) -> Option<Arc<RenderImage>> {
    let RawWindowHandle::Win32(handle) = HasWindowHandle::window_handle(window).ok()?.as_raw()
    else {
        return None;
    };
    let hwnd = handle.hwnd.get() as _;
    let mut rect = RECT::default();
    // SAFETY: the HWND belongs to this live GPUI window on the UI thread.
    if unsafe { GetClientRect(hwnd, &mut rect) } == 0 {
        return None;
    }
    let (w, h) = (rect.right, rect.bottom);
    if w < 4 || h < 4 || i64::from(w) * i64::from(h) > 16_777_216 {
        return None;
    }
    let mut info = BITMAPINFO::default();
    info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = w;
    info.bmiHeader.biHeight = -h;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    let mut bits = ptr::null_mut();
    // SAFETY: top-down 32-bit DIB rows are aligned and exactly w*4 bytes.
    // All reads finish before the old bitmap is restored and the DIB destroyed.
    let small = unsafe {
        let dc = CreateCompatibleDC(ptr::null_mut());
        if dc.is_null() {
            return None;
        }
        let bmp = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, ptr::null_mut(), 0);
        if bmp.is_null() {
            DeleteDC(dc);
            return None;
        }
        let old = SelectObject(dc, bmp);
        let shot = if !old.is_null() && !bits.is_null() && PrintWindow(hwnd, dc, 3) != 0 {
            GdiFlush();
            let bytes = std::slice::from_raw_parts(bits as *const u8, (w * h * 4) as usize);
            sample(bytes, w as usize, h as usize)
        } else {
            None
        };
        if !old.is_null() {
            SelectObject(dc, old);
        }
        DeleteObject(bmp);
        DeleteDC(dc);
        shot
    }?;
    let blurred = image::imageops::fast_blur(&small, 1.25 * window.scale_factor());
    Some(Arc::new(RenderImage::new([image::Frame::new(blurred)])))
}

fn sample(data: &[u8], w: usize, h: usize) -> Option<image::RgbaImage> {
    // GPUI render textures and Windows DIBs both use BGRA byte order.
    let mut visible = false;
    let small = image::RgbaImage::from_fn((w / 4) as u32, (h / 4) as u32, |x, y| {
        let start = (y as usize * 4 * w + x as usize * 4) * 4;
        let mut sum = [0u16; 3];
        for row in 0..4 {
            let offset = start + row * w * 4;
            for p in data[offset..offset + 16].chunks_exact(4) {
                for c in 0..3 {
                    sum[c] += u16::from(p[c]);
                }
            }
        }
        visible |= sum != [0; 3];
        image::Rgba([
            (sum[0] / 16) as u8,
            (sum[1] / 16) as u8,
            (sum[2] / 16) as u8,
            255,
        ])
    });
    visible.then_some(small)
}

#[test]
fn backdrop_handles_odd_sizes_and_blank_frames() {
    assert!(sample(&[0; 100], 5, 5).is_none());
    let img = sample(&[12, 34, 56, 0].repeat(77), 11, 7).unwrap();
    assert_eq!(img.dimensions(), (2, 1));
    assert_eq!(img.get_pixel(1, 0).0, [12, 34, 56, 255]);
}
