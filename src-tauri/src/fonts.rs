//! The font families installed on this Mac, for the font pickers in Settings,
//! each with its kind (serif, sans, mono) so the picker can group them.

use std::sync::OnceLock;

#[derive(serde::Serialize, Clone)]
pub struct FontFamily {
    pub name: String,
    /// "serif", "sans", "mono" or "other" (scripts, display faces).
    pub kind: &'static str,
}

/// Every family, sorted by name; asked of Core Text once, then kept.
pub fn families() -> Vec<FontFamily> {
    static FAMILIES: OnceLock<Vec<FontFamily>> = OnceLock::new();
    FAMILIES.get_or_init(read).clone()
}

#[cfg(target_os = "macos")]
fn read() -> Vec<FontFamily> {
    use objc2_core_foundation::{CFArray, CFString};
    use objc2_core_text::{
        CTFont, CTFontManagerCopyAvailableFontFamilyNames, CTFontOrientation, CTFontStylisticClass, CTFontSymbolicTraits,
    };

    /// Whether "i" and "W" are as wide: monospaced, whatever the font claims.
    fn fixed_pitch(font: &CTFont) -> bool {
        let chars: [u16; 2] = ['i' as u16, 'W' as u16];
        let mut glyphs = [0u16; 2];
        // SAFETY: both buffers hold `count` items.
        let mapped = unsafe {
            font.glyphs_for_characters(
                std::ptr::NonNull::from(&chars).cast(),
                std::ptr::NonNull::from(&mut glyphs).cast(),
                2,
            )
        };
        if !mapped {
            return false;
        }
        let width = |g: &mut u16| unsafe {
            font.advances_for_glyphs(CTFontOrientation::Horizontal, std::ptr::NonNull::from(g), std::ptr::null_mut(), 1)
        };
        let (i, w) = (width(&mut glyphs[0]), width(&mut glyphs[1]));
        i > 0.0 && (i - w).abs() < 0.01
    }

    // SAFETY: the function returns an array of CFStrings, as documented.
    let names = unsafe { CTFontManagerCopyAvailableFontFamilyNames() };
    let names: &CFArray<CFString> = unsafe { names.cast_unchecked() };
    let serif = [
        CTFontStylisticClass::ClassOldStyleSerifs,
        CTFontStylisticClass::ClassTransitionalSerifs,
        CTFontStylisticClass::ClassModernSerifs,
        CTFontStylisticClass::ClassClarendonSerifs,
        CTFontStylisticClass::ClassSlabSerifs,
        CTFontStylisticClass::ClassFreeformSerifs,
    ]
    .map(|c| c.bits());
    let mut out: Vec<FontFamily> = Vec::new();
    for name in names {
        let family = name.to_string();
        // Dot-names are the system's private faces (".SF NS"), not for picking.
        if family.is_empty() || family.starts_with('.') {
            continue;
        }
        // SAFETY: a valid family name and size, and no transform.
        let font = unsafe { CTFont::with_name(&name, 12.0, std::ptr::null()) };
        let traits = unsafe { font.symbolic_traits() };
        let class = traits.bits() & CTFontSymbolicTraits::TraitClassMask.bits();
        // Symbol fonts (Webdings, Zapf Dingbats) can't set prose.
        if class == CTFontStylisticClass::ClassSymbolic.bits() {
            continue;
        }
        let kind = if traits.contains(CTFontSymbolicTraits::TraitMonoSpace) || fixed_pitch(&font) {
            "mono"
        } else if serif.contains(&class) {
            "serif"
        } else if class == CTFontStylisticClass::ClassSansSerif.bits() {
            "sans"
        } else {
            "other"
        };
        out.push(FontFamily { name: family, kind });
    }
    out.sort_by_key(|f| f.name.to_lowercase());
    out.dedup_by(|a, b| a.name == b.name);
    out
}

#[cfg(not(target_os = "macos"))]
fn read() -> Vec<FontFamily> {
    Vec::new()
}

/// The fonts installed on this computer. Async, so Core Text's look at
/// every family happens off the main thread.
#[tauri::command]
pub async fn system_fonts() -> Vec<FontFamily> {
    tauri::async_runtime::spawn_blocking(families).await.unwrap_or_default()
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    #[test]
    fn the_macs_own_fonts_are_listed_by_kind() {
        let all = super::families();
        let kind = |n: &str| all.iter().find(|f| f.name == n).map(|f| f.kind);
        assert_eq!(kind("Menlo"), Some("mono"));
        assert_eq!(kind("Georgia"), Some("serif"));
        assert_eq!(kind("Helvetica"), Some("sans"));
        assert!(all.iter().all(|f| !f.name.starts_with('.')));

    }
}
