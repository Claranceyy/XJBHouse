use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::f32::consts::PI;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::OnceLock;

const SAMPLE_RATE: u32 = 48_000;

static SOUND_ENABLED: AtomicBool = AtomicBool::new(true);
static COUNTDOWN_SEC: AtomicU32 = AtomicU32::new(3);
static PREFS_LOADED: AtomicBool = AtomicBool::new(false);
static ACTIVE_HMD_AUDIO_HINTS: AtomicU32 = AtomicU32::new(0);

const HINT_VD: u32 = 1 << 0;
const HINT_PICO: u32 = 1 << 1;
const HINT_STEAMLINK: u32 = 1 << 2;
const HINT_OCULUS: u32 = 1 << 3;

pub fn update_hmd_audio_hint(state_frame: &Value) {
    let Some(hmd) = state_frame.get("hmd").and_then(Value::as_object) else {
        ACTIVE_HMD_AUDIO_HINTS.store(0, Ordering::Relaxed);
        return;
    };
    if !hmd.get("connected").and_then(Value::as_bool).unwrap_or(false) {
        ACTIVE_HMD_AUDIO_HINTS.store(0, Ordering::Relaxed);
        return;
    }
    let mut sig = String::new();
    for key in [
        "trackingSystem",
        "resourceRoot",
        "registeredDeviceType",
        "driverVersion",
        "manufacturer",
    ] {
        if let Some(s) = hmd.get(key).and_then(Value::as_str) {
            sig.push_str(&s.to_ascii_lowercase());
            sig.push(' ');
        }
    }
    let mut bits = 0u32;
    if sig.contains("virtualdesktop") || sig.contains("virtual desktop") {
        bits |= HINT_VD;
    }
    if sig.contains("pico") {
        bits |= HINT_PICO;
    }
    if sig.contains("vrlink") || sig.contains("steamlink") {
        bits |= HINT_STEAMLINK;
    }
    if sig.contains("oculus") {
        bits |= HINT_OCULUS;
    }
    ACTIVE_HMD_AUDIO_HINTS.store(bits, Ordering::Relaxed);
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalibPrefs {
    pub sound_enabled: bool,
    pub countdown_sec: u32,
}

impl Default for CalibPrefs {
    fn default() -> Self {
        Self {
            sound_enabled: true,
            countdown_sec: 3,
        }
    }
}

fn prefs_path() -> PathBuf {
    let base_dir = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("XDG_CONFIG_HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base_dir.join("XJBHouse").join("calib_prefs.json")
}

fn normalize_countdown(sec: u32) -> u32 {
    match sec {
        0 | 3 | 5 => sec,
        _ => 3,
    }
}

pub fn refresh_prefs_from_disk() -> CalibPrefs {
    let p = prefs_path();
    if let Ok(bytes) = fs::read(&p) {
        if let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) {
            let sound = parsed
                .get("soundEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let cd = parsed
                .get("countdownSec")
                .and_then(Value::as_u64)
                .map(|v| normalize_countdown(v as u32))
                .unwrap_or(3);
            SOUND_ENABLED.store(sound, Ordering::Release);
            COUNTDOWN_SEC.store(cd, Ordering::Release);
            PREFS_LOADED.store(true, Ordering::Release);
            return CalibPrefs {
                sound_enabled: sound,
                countdown_sec: cd,
            };
        }
    }
    PREFS_LOADED.store(true, Ordering::Release);
    CalibPrefs {
        sound_enabled: SOUND_ENABLED.load(Ordering::Acquire),
        countdown_sec: COUNTDOWN_SEC.load(Ordering::Acquire),
    }
}

pub fn get_prefs() -> CalibPrefs {
    refresh_prefs_from_disk()
}

pub fn is_sound_enabled_fresh() -> bool {
    refresh_prefs_from_disk().sound_enabled
}

pub fn set_prefs(sound_enabled: Option<bool>, countdown_sec: Option<u32>) -> CalibPrefs {
    if !PREFS_LOADED.load(Ordering::Acquire) {
        let _ = refresh_prefs_from_disk();
    }
    if let Some(s) = sound_enabled {
        SOUND_ENABLED.store(s, Ordering::Release);
    }
    if let Some(c) = countdown_sec {
        COUNTDOWN_SEC.store(normalize_countdown(c), Ordering::Release);
    }
    let next = CalibPrefs {
        sound_enabled: SOUND_ENABLED.load(Ordering::Acquire),
        countdown_sec: COUNTDOWN_SEC.load(Ordering::Acquire),
    };
    let p = prefs_path();
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = p.with_extension(format!("{}.tmp", std::process::id()));
    let body = json!({
        "soundEnabled": next.sound_enabled,
        "countdownSec": next.countdown_sec,
    });
    if let Ok(bytes) = serde_json::to_vec_pretty(&body) {
        if fs::write(&tmp, bytes).is_ok() {
            let _ = fs::rename(&tmp, &p);
        } else {
            let _ = fs::remove_file(&tmp);
        }
    }
    next
}

struct PcmCue {
    bytes: Vec<u8>,
    duration_ms: u64,
}

struct CueBank {
    tick: PcmCue,
    start: PcmCue,
    aligned: PcmCue,
    error: PcmCue,
}

static CUE_BANK: OnceLock<CueBank> = OnceLock::new();

fn smooth_envelope(t: f32, dur: f32, attack: f32, sustain_end: f32, sustain_level: f32) -> f32 {
    if t < 0.0 || t >= dur {
        return 0.0;
    }
    if t < attack {
        let u = (t / attack.max(1e-4)).clamp(0.0, 1.0);
        0.5 * (1.0 - (PI * u).cos())
    } else if t < sustain_end {
        let u = ((t - attack) / (sustain_end - attack).max(1e-4)).clamp(0.0, 1.0);
        1.0 - (1.0 - sustain_level) * u
    } else {
        let u = ((t - sustain_end) / (dur - sustain_end).max(1e-4)).clamp(0.0, 1.0);
        sustain_level * 0.5 * (1.0 + (PI * u).cos())
    }
}

fn encode_stereo_s16le(samples: &[f32], duration_ms: u64) -> PcmCue {
    let mut bytes = Vec::with_capacity(samples.len() * 4);
    for &s in samples {
        let clamped = (s.clamp(-0.95, 0.95) * 32767.0) as i16;
        let le = clamped.to_le_bytes();
        // Left + Right channels
        bytes.extend_from_slice(&le);
        bytes.extend_from_slice(&le);
    }
    PcmCue { bytes, duration_ms }
}

fn synth_tick() -> PcmCue {
    let dur = 0.095_f32;
    let total = (SAMPLE_RATE as f32 * dur) as usize;
    let mut buf = Vec::with_capacity(total);
    for i in 0..total {
        let t = i as f32 / SAMPLE_RATE as f32;
        let env = smooth_envelope(t, dur, 0.005, 0.038, 0.65);
        let f0 = (2.0 * PI * 880.0 * t).sin();
        let f1 = 0.25 * (2.0 * PI * 1760.0 * t).sin();
        buf.push(0.46 * env * (0.82 * f0 + f1));
    }
    encode_stereo_s16le(&buf, 100)
}

fn synth_start() -> PcmCue {
    let dur = 0.250_f32;
    let total = (SAMPLE_RATE as f32 * dur) as usize;
    let mut buf = Vec::with_capacity(total);
    let mut phase = 0.0_f32;
    for i in 0..total {
        let t = i as f32 / SAMPLE_RATE as f32;
        // Two-step rising chime G5 (784 Hz) -> D6 (1174.66 Hz)
        let freq = if t < 0.095 {
            783.99
        } else {
            let glide = ((t - 0.095) / 0.025).clamp(0.0, 1.0);
            783.99 + (1174.66 - 783.99) * glide
        };
        phase += 2.0 * PI * freq / SAMPLE_RATE as f32;
        let note_env = if t < 0.095 {
            smooth_envelope(t, 0.105, 0.006, 0.065, 0.72)
        } else {
            smooth_envelope(t - 0.090, dur - 0.090, 0.006, 0.085, 0.68)
        };
        let wave = phase.sin() + 0.18 * (2.0 * phase).sin();
        buf.push(0.50 * note_env * 0.85 * wave);
    }
    encode_stereo_s16le(&buf, 260)
}

fn synth_aligned() -> PcmCue {
    let dur = 0.480_f32;
    let total = (SAMPLE_RATE as f32 * dur) as usize;
    let mut buf = vec![0.0_f32; total];
    let notes: &[(f32, f32, f32, f32)] = &[
        // (freq, start_s, dur_s, gain)
        (523.25, 0.000, 0.190, 0.34), // C5
        (659.25, 0.085, 0.200, 0.34), // E5
        (783.99, 0.170, 0.290, 0.34), // G5
        (1046.50, 0.170, 0.305, 0.30), // C6
    ];
    for &(freq, t0, ndur, gain) in notes {
        let i0 = (t0 * SAMPLE_RATE as f32) as usize;
        let n = (ndur * SAMPLE_RATE as f32) as usize;
        for k in 0..n {
            let idx = i0 + k;
            if idx >= total {
                break;
            }
            let lt = k as f32 / SAMPLE_RATE as f32;
            let env = smooth_envelope(lt, ndur, 0.008, ndur * 0.45, 0.68);
            let s = (2.0 * PI * freq * lt).sin() + 0.15 * (4.0 * PI * freq * lt).sin();
            buf[idx] += gain * env * 0.88 * s;
        }
    }
    encode_stereo_s16le(&buf, 490)
}

fn synth_error() -> PcmCue {
    let dur = 0.310_f32;
    let total = (SAMPLE_RATE as f32 * dur) as usize;
    let mut buf = vec![0.0_f32; total];
    let notes: &[(f32, f32, f32, f32)] = &[
        (440.00, 0.000, 0.145, 0.42), // A4
        (311.13, 0.135, 0.170, 0.44), // Eb4
    ];
    for &(freq, t0, ndur, gain) in notes {
        let i0 = (t0 * SAMPLE_RATE as f32) as usize;
        let n = (ndur * SAMPLE_RATE as f32) as usize;
        for k in 0..n {
            let idx = i0 + k;
            if idx >= total {
                break;
            }
            let lt = k as f32 / SAMPLE_RATE as f32;
            let env = smooth_envelope(lt, ndur, 0.006, ndur * 0.50, 0.70);
            let s = (2.0 * PI * freq * lt).sin() + 0.22 * (4.0 * PI * freq * lt).sin();
            buf[idx] += gain * env * 0.85 * s;
        }
    }
    encode_stereo_s16le(&buf, 320)
}

fn cue_bank() -> &'static CueBank {
    CUE_BANK.get_or_init(|| CueBank {
        tick: synth_tick(),
        start: synth_start(),
        aligned: synth_aligned(),
        error: synth_error(),
    })
}

#[cfg(target_os = "windows")]
mod win_audio {
    use super::{PcmCue, SAMPLE_RATE};
    use std::time::{Duration, Instant};

    const WAVE_MAPPER: u32 = 0xFFFF_FFFF;
    const WAVE_FORMAT_PCM: u16 = 1;
    const CALLBACK_NULL: u32 = 0;
    const WHDR_DONE: u32 = 0x0000_0001;

    #[repr(C)]
    struct WaveFormatEx {
        w_format_tag: u16,
        n_channels: u16,
        n_samples_per_sec: u32,
        n_avg_bytes_per_sec: u32,
        n_block_align: u16,
        w_bits_per_sample: u16,
        cb_size: u16,
    }

    #[repr(C)]
    struct WaveHdr {
        lp_data: *mut u8,
        dw_buffer_length: u32,
        dw_bytes_recorded: u32,
        dw_user: usize,
        dw_flags: u32,
        dw_loops: u32,
        lp_next: *mut WaveHdr,
        reserved: usize,
    }

    #[repr(C)]
    struct WaveOutCapsW {
        w_mid: u16,
        w_pid: u16,
        v_driver_version: u32,
        sz_pname: [u16; 32],
        dw_formats: u32,
        w_channels: u16,
        w_reserved1: u16,
        dw_support: u32,
    }

    #[link(name = "winmm")]
    extern "system" {
        fn waveOutGetNumDevs() -> u32;
        fn waveOutGetDevCapsW(u_device_id: usize, pwoc: *mut WaveOutCapsW, cbwoc: u32) -> u32;
        fn waveOutOpen(
            phwo: *mut *mut core::ffi::c_void,
            u_device_id: u32,
            pwfx: *const WaveFormatEx,
            dw_callback: usize,
            dw_instance: usize,
            fdw_open: u32,
        ) -> u32;
        fn waveOutPrepareHeader(
            hwo: *mut core::ffi::c_void,
            pwh: *mut WaveHdr,
            cbwh: u32,
        ) -> u32;
        fn waveOutWrite(hwo: *mut core::ffi::c_void, pwh: *mut WaveHdr, cbwh: u32) -> u32;
        fn waveOutUnprepareHeader(
            hwo: *mut core::ffi::c_void,
            pwh: *mut WaveHdr,
            cbwh: u32,
        ) -> u32;
        fn waveOutReset(hwo: *mut core::ffi::c_void) -> u32;
        fn waveOutClose(hwo: *mut core::ffi::c_void) -> u32;
    }

    fn play_on_device_blocking(device_id: u32, cue: &'static PcmCue) {
        let fmt = WaveFormatEx {
            w_format_tag: WAVE_FORMAT_PCM,
            n_channels: 2,
            n_samples_per_sec: SAMPLE_RATE,
            n_avg_bytes_per_sec: SAMPLE_RATE * 4,
            n_block_align: 4,
            w_bits_per_sample: 16,
            cb_size: 0,
        };
        unsafe {
            let mut hwo: *mut core::ffi::c_void = core::ptr::null_mut();
            if waveOutOpen(&mut hwo, device_id, &fmt, 0, 0, CALLBACK_NULL) != 0 || hwo.is_null() {
                return;
            }
            // Keep an owned mutable buffer copy on this thread's stack/heap until waveOutClose
            let mut local_pcm = cue.bytes.clone();
            let mut hdr = WaveHdr {
                lp_data: local_pcm.as_mut_ptr(),
                dw_buffer_length: local_pcm.len() as u32,
                dw_bytes_recorded: 0,
                dw_user: 0,
                dw_flags: 0,
                dw_loops: 0,
                lp_next: core::ptr::null_mut(),
                reserved: 0,
            };
            let hdr_size = core::mem::size_of::<WaveHdr>() as u32;
            if waveOutPrepareHeader(hwo, &mut hdr, hdr_size) == 0 {
                if waveOutWrite(hwo, &mut hdr, hdr_size) == 0 {
                    let deadline =
                        Instant::now() + Duration::from_millis(cue.duration_ms.saturating_add(220));
                    while Instant::now() < deadline {
                        let flags = core::ptr::read_volatile(&hdr.dw_flags);
                        if (flags & WHDR_DONE) != 0 {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(12));
                    }
                    if (core::ptr::read_volatile(&hdr.dw_flags) & WHDR_DONE) == 0 {
                        let _ = waveOutReset(hwo);
                    }
                }
                let _ = waveOutUnprepareHeader(hwo, &mut hdr, hdr_size);
            }
            let _ = waveOutClose(hwo);
        }
    }

    fn device_name_lower(dev_id: u32) -> Option<String> {
        unsafe {
            let mut caps: WaveOutCapsW = core::mem::zeroed();
            let rc = waveOutGetDevCapsW(
                dev_id as usize,
                &mut caps,
                core::mem::size_of::<WaveOutCapsW>() as u32,
            );
            if rc != 0 {
                return None;
            }
            let end = caps
                .sz_pname
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(caps.sz_pname.len());
            Some(String::from_utf16_lossy(&caps.sz_pname[..end]).to_lowercase())
        }
    }

    fn is_microphone_loopback_name(name: &str) -> bool {
        name.contains("microphone") || name.contains("麦克风")
    }

    /// Resolves secondary VR headset waveOut endpoints (`dev_id >= 1`) when the user's Windows
    /// Default Audio Output (`dev_id == 0`, e.g. Voicemeeter or desktop speakers) is separate
    /// from their active VR streaming headset speaker (Virtual Desktop / PICO Connect / Steam Link / Quest Link).
    fn find_extra_vr_streamer_devices() -> Vec<u32> {
        let streamers = crate::detect_running_streamers_windows();
        let hmd_hints = super::ACTIVE_HMD_AUDIO_HINTS.load( std::sync::atomic::Ordering::Relaxed);
        let vr_active = crate::vr_overlay::is_overlay_process_running()
            || !streamers.is_empty()
            || hmd_hints != 0;
        if !vr_active {
            return Vec::new();
        }
        let want_vd =
            (hmd_hints & super::HINT_VD) != 0 || streamers.iter().any(|s| s == "virtual_desktop");
        let want_pico = (hmd_hints & super::HINT_PICO) != 0
            || streamers
                .iter()
                .any(|s| s == "pico_connect" || s == "usb_pico");
        let want_steamlink = (hmd_hints & super::HINT_STEAMLINK) != 0
            || streamers.iter().any(|s| s == "steam_link");
        let want_oculus = (hmd_hints & super::HINT_OCULUS) != 0
            || streamers
                .iter()
                .any(|s| s == "quest_link" || s == "usb_quest");

        let count = unsafe { waveOutGetNumDevs() };
        if count <= 1 {
            return Vec::new();
        }

        let mut extra = Vec::new();
        // Device 0 is always the Windows Default Audio Output (already covered by WAVE_MAPPER),
        // so scanning 1..count guarantees zero duplicate playback on the same physical endpoint.
        for dev_id in 1..count {
            let Some(name) = device_name_lower(dev_id) else {
                continue;
            };
            if is_microphone_loopback_name(&name) {
                continue;
            }
            let matched = (want_vd && name.contains("virtual desktop audio"))
                || (want_pico && (name.contains("pico streaming") || name.contains("pico扬声器")))
                || (want_steamlink && name.contains("steam streaming speakers"))
                || (want_oculus && name.contains("oculus virtual audio"));
            if matched {
                extra.push(dev_id);
            }
        }
        extra
    }

    pub fn play_cue_async(cue: &'static PcmCue) {
        let _ = std::thread::Builder::new()
            .name("xjb-calib-sfx".to_string())
            .spawn(move || {
                let extras = find_extra_vr_streamer_devices();
                for dev_id in extras {
                    let _ = std::thread::Builder::new()
                        .name("xjb-calib-sfx-vr".to_string())
                        .spawn(move || {
                            play_on_device_blocking(dev_id, cue);
                        });
                }
                play_on_device_blocking(WAVE_MAPPER, cue);
            });
    }
}

pub fn play_calib_sound(kind: &str) {
    let bank = cue_bank();
    let cue: &'static PcmCue = match kind {
        "tick" => &bank.tick,
        "start" => &bank.start,
        "aligned" => &bank.aligned,
        "error" => &bank.error,
        _ => return,
    };
    #[cfg(target_os = "windows")]
    {
        win_audio::play_cue_async(cue);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cue;
    }
}

/// Tracks driver `spaceCalib` telemetry transitions so completion (`aligned`) and failure (`error`)
/// audio cues play reliably even when the SteamVR Dashboard is closed or the Desktop window is minimized.
#[derive(Default)]
pub struct CalibStateAudioMonitor {
    initialized: bool,
    prev_active: bool,
    prev_sampling_or_computing: bool,
}

impl CalibStateAudioMonitor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn update(&mut self, state_frame: &Value) -> Option<&'static str> {
        let Some(sc) = state_frame.get("spaceCalib").and_then(Value::as_object) else {
            return None;
        };
        let enabled = sc.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        let state_str = sc.get("state").and_then(Value::as_str).unwrap_or("");
        let continuous = sc
            .get("continuous")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let mount_learned = sc
            .get("mountLearned")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let sampling_or_computing =
            enabled && (state_str == "sampling" || state_str == "computing");
        let now_active = enabled
            && (state_str == "sampling"
                || state_str == "computing"
                || state_str == "learning_mount"
                || (continuous && !mount_learned && state_str == "frozen_coasting"));

        if !self.initialized {
            self.initialized = true;
            self.prev_active = now_active;
            self.prev_sampling_or_computing = sampling_or_computing;
            return None;
        }

        let was_active = self.prev_active;
        let was_sampling = self.prev_sampling_or_computing;
        self.prev_active = now_active;
        self.prev_sampling_or_computing = sampling_or_computing;

        if was_active && !now_active {
            if enabled && (state_str == "aligned" || (continuous && mount_learned)) {
                return Some("aligned");
            }
            if was_sampling && state_str == "error" {
                return Some("error");
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synthesized_cues_are_non_empty_and_bounded() {
        let bank = cue_bank();
        assert!(bank.tick.bytes.len() > 16_000);
        assert!(bank.start.bytes.len() > 40_000);
        assert!(bank.aligned.bytes.len() > 80_000);
        assert!(bank.error.bytes.len() > 50_000);
        // 4 bytes per stereo frame (L16 + R16)
        assert_eq!(bank.tick.bytes.len() % 4, 0);
        assert_eq!(bank.aligned.bytes.len() % 4, 0);
    }

    #[test]
    fn monitor_ignores_boot_aligned_and_fires_on_completion_and_error() {
        let mut mon = CalibStateAudioMonitor::new();
        // Already aligned at boot -> silent
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "aligned", "continuous": false, "mountLearned": false }
            })),
            None
        );

        // Static sampling -> computing -> aligned -> fires "aligned" once
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "sampling", "continuous": false, "mountLearned": false }
            })),
            None
        );
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "computing", "continuous": false, "mountLearned": false }
            })),
            None
        );
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "aligned", "continuous": false, "mountLearned": false }
            })),
            Some("aligned")
        );
        // Subsequent aligned frames -> silent
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "aligned", "continuous": false, "mountLearned": false }
            })),
            None
        );

        // Continuous learning_mount -> mountLearned -> fires "aligned"
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "learning_mount", "continuous": true, "mountLearned": false }
            })),
            None
        );
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "aligned", "continuous": true, "mountLearned": true }
            })),
            Some("aligned")
        );

        // Sampling -> error -> fires "error"
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "sampling", "continuous": false, "mountLearned": false }
            })),
            None
        );
        assert_eq!(
            mon.update(&json!({
                "spaceCalib": { "enabled": true, "state": "error", "continuous": false, "mountLearned": false }
            })),
            Some("error")
        );
    }
}
