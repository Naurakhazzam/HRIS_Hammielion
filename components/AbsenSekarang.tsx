'use client'

import { useState, useRef, useEffect } from 'react'
import { createClient } from '@/lib/supabase/client'
import { localDateStr, wibTimeStr } from '@/lib/date'
import { syncServerClock, serverNow, serverTodayStr } from '@/lib/serverClock'
import { resolveHomeSchedule, matchSchedule, calcLateMinutes, calcOvertimeHours, distanceMeters, type WorkSchedule } from '@/lib/attendanceSchedule'
import { fetchAlphaAlerts } from '@/lib/alphaDetection'
import { fetchIncompleteCheckouts } from '@/lib/checkoutClarification'
import { fetchOvertimeClaimAlerts } from '@/lib/overtimeClaim'
import { fetchLateClarificationAlerts } from '@/lib/lateClarification'
import Link from 'next/link'

type Props = { employeeId: string; employeeName: string; onDone?: () => void; mode?: 'gps' | 'qr'; qrBranchId?: string; qrBranchName?: string }

type BranchGeo = { id: string; name: string; latitude: number | null; longitude: number | null; checkin_radius_meters: number }
type TodayRow = { id: string; check_in: string | null; check_out: string | null; source: string } | null
type WorkScheduleRow = WorkSchedule & { id: string }
type BranchShiftRow = { check_in_time: string; check_out_time: string | null; detect_until: string | null; allow_overtime: boolean }

type Step = 'idle' | 'confirm-action' | 'confirm-perbantuan' | 'locating' | 'camera' | 'preview' | 'uploading' | 'confirm-swap' | 'pick-date'

// Jarak minimum antara absen masuk & absen pulang — mencegah absen pulang yang terlalu
// berdekatan (salah pencet atau disengaja memalsukan kehadiran). Dicek di sini (UX, supaya
// pesannya jelas SEBELUM buka kamera) dan juga di database (RLS attendances_mobile_checkin_update,
// supaya tidak bisa dilewati lewat jalur lain).
const MIN_CHECKOUT_GAP_MINUTES = 15

// Umur maksimal foto dari jalur cadangan kamera bawaan HP (lihat handleFileCaptured).
const PHOTO_MAX_AGE_MS = 3 * 60 * 1000

// Pengambilan GPS (lihat getBestPosition): berhenti begitu akurasi sebaik ini, atau setelah
// selang waktu ini dengan bacaan terbaik yang didapat.
const GPS_GOOD_ACCURACY_M = 15
const GPS_SAMPLE_MS = 8000

// Gagal radius dihitung per (karyawan, tanggal, masuk/pulang) di sessionStorage supaya tetap
// teringat setelah halaman di-refresh: gagal ke-1 -> tombol Refresh, gagal lagi -> Absen Darurat.
function gpsFailKey(employeeId: string, action: 'in' | 'out') {
  return `absen-gps-fail:${employeeId}:${serverTodayStr()}:${action}`
}
function readGpsFails(key: string): number {
  try { return Number(sessionStorage.getItem(key) || 0) } catch { return 0 }
}
function writeGpsFails(key: string, n: number) {
  try { sessionStorage.setItem(key, String(n)) } catch { /* private mode dll -- pakai hitungan di memori */ }
}

// Tanggal 1 bulan berjalan menurut jam server (WIB) -- untuk kalender tukar libur.
function serverMonthStart(): Date {
  const [y, m] = serverTodayStr().split('-').map(Number)
  return new Date(y, m - 1, 1)
}

// Absen mandiri lewat HP — foto WAJIB diambil langsung dari kamera di dalam halaman ini
// (getUserMedia + canvas), tidak pernah melewati galeri/file picker OS, supaya tidak bisa kirim
// foto lama/hasil edit. Radius dicek di client sebelum kamera dibuka; RLS di database cuma
// membatasi SIAPA/TANGGAL/SUMBER (lihat migrasi attendances_mobile_checkin_*) — tidak bisa
// memverifikasi keaslian koordinat GPS yang dikirim browser, itu batas wajar untuk absen berbasis web.
export default function AbsenSekarang({ employeeId, employeeName, onDone, mode = 'gps', qrBranchId, qrBranchName }: Props) {
  const supabase = createClient()
  const [loading, setLoading] = useState(true)
  const [branch, setBranch] = useState<BranchGeo | null>(null)
  const [today, setToday] = useState<TodayRow>(null)
  const [schedules, setSchedules] = useState<WorkScheduleRow[]>([])
  const [customCheckIn, setCustomCheckIn] = useState<string | null>(null)
  const [customCheckOut, setCustomCheckOut] = useState<string | null>(null)
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  // Peringatan "cek Portal Anda" -- muncul begitu absen (masuk/pulang) berhasil, KALAU karyawan
  // ini punya hari Alpha otomatis yang masih bisa/perlu diklarifikasi (belum lewat batas 2 hari).
  // Ini titik pertemuan paling pasti karyawan lihat, karena absen wajib dilakukan tiap hari --
  // beda dari Portal Saya yang mungkin tidak rutin dibuka sendiri.
  const [showAlphaReminder, setShowAlphaReminder] = useState(false)
  // Sama seperti showAlphaReminder di atas, tapi untuk "Lupa Absen Pulang" (sudah absen masuk
  // hari sebelumnya, belum absen pulang) -- lihat lib/checkoutClarification.ts.
  const [showCheckoutReminder, setShowCheckoutReminder] = useState(false)
  // Sama pola-nya lagi, untuk lembur yang terdeteksi tapi belum diklaim (foto kertas lembur) --
  // lihat lib/overtimeClaim.ts. Batas klaim 3 hari, jadi pengingat ini penting supaya tidak hangus.
  const [showOvertimeReminder, setShowOvertimeReminder] = useState(false)
  // Telat lebih dari 30 menit wajib dijelaskan -- lihat lib/lateClarification.ts.
  const [showLateReminder, setShowLateReminder] = useState(false)
  // Dept/posisi karyawan — dipakai buat replikasi PERSIS aturan pengecualian lembur/telat yang
  // sudah berlaku di trigger DB calc_attendance_times() (dipakai absen masuk & import fingerprint):
  // Team Gudang tidak pernah dapat lembur, Helper di cabang Gudang tidak pernah dapat lembur/telat.
  // Absen PULANG lewat HP/QR cuma meng-update baris (check_in tidak berubah), jadi trigger itu
  // SKIP menghitung ulang dan percaya begitu saja nilai dari HP — makanya pengecualian ini harus
  // dicek juga di sini, kalau tidak Team Gudang/Helper Gudang bisa lolos dapat lembur dari HP.
  const [deptName, setDeptName] = useState<string | null>(null)
  const [posName, setPosName] = useState<string | null>(null)

  // "Perbantuan" — QR di-scan bukan di cabang penempatan karyawan (lihat absen-qr/[token]).
  // isPerbantuanAction dicek per-AKSI (absen masuk & pulang independen, lihat penjelasan di
  // handleConfirmYes), bukan sekali untuk sepanjang hari — supaya "datang di cabang sendiri,
  // pulang perbantuan di cabang lain" (atau sebaliknya) tercatat akurat untuk masing-masing.
  const isBranchMismatch = mode === 'qr' && !!qrBranchId && !!branch?.id && qrBranchId !== branch.id
  const [isPerbantuanAction, setIsPerbantuanAction] = useState(false)
  const [branchShifts, setBranchShifts] = useState<BranchShiftRow[]>([])
  // Jadwal shift CABANG SENDIRI (bukan perbantuan) -- dipakai supaya pesan telat/lembur yang
  // muncul langsung di HP sama persis dengan yang nanti tersimpan di database (trigger
  // calc_attendance_times() sekarang juga mengutamakan jadwal cabang di atas jadwal departemen
  // generik, lihat lib/attendanceSchedule.ts resolveHomeSchedule()).
  const [homeBranchShifts, setHomeBranchShifts] = useState<BranchShiftRow[]>([])
  // null = belum ada jadwal roster untuk hari ini (HR belum atur — biarkan absen jalan seperti biasa).
  // true/false = roster HARI INI (dibaca ulang tiap fetchContext, jadi kalau HR menggeser jadwal
  // libur ke tanggal lain, nilai ini otomatis ikut berubah tanpa perlu kode tambahan).
  const [todayIsDayOff, setTodayIsDayOff] = useState<boolean | null>(null)

  // Absen QR juga wajib GPS dalam radius cabang TEMPAT QR (bukan cabang penempatan -- bisa
  // perbantuan), supaya foto/link QR yang disebar tidak bisa dipakai absen dari rumah. Cabang
  // yang belum diisi koordinatnya di menu Cabang tetap jalan tanpa GPS seperti sebelumnya.
  // Dicek juga di database (trigger enforce_checkin_radius, migr 114).
  const [qrBranch, setQrBranch] = useState<BranchGeo | null>(null)
  const geoTarget = mode === 'qr' ? qrBranch : branch
  const needsGps = mode === 'gps' || (geoTarget?.latitude != null && geoTarget?.longitude != null)

  const [step, setStep] = useState<Step>('idle')
  const [geo, setGeo] = useState<{ lat: number; lng: number; distance: number; accuracy: number; radius: number; branchName: string; emergency: boolean } | null>(null)
  // Terdeteksi di luar radius: 'refresh' = gagal pertama (tawarkan muat ulang halaman),
  // 'emergency' = masih gagal setelah refresh (tawarkan Absen Darurat, ditandai untuk dicek HR).
  const [gpsFail, setGpsFail] = useState<{ stage: 'refresh' | 'emergency'; text: string; pending?: { lat: number; lng: number; distance: number; accuracy: number; radius: number; branchName: string } } | null>(null)
  // Cadangan kalau sessionStorage tidak bisa dipakai (hitungan hilang saat refresh) -- jangan
  // sampai karyawan terjebak di tombol Refresh terus.
  const gpsFailMemRef = useRef(0)
  const [capturedBlob, setCapturedBlob] = useState<Blob | null>(null)
  const [capturedUrl, setCapturedUrl] = useState<string | null>(null)
  // Video kamera butuh waktu singkat sebelum videoWidth/videoHeight benar-benar terisi
  // (metadata belum termuat) — kalau "Ambil Foto" diklik sebelum itu, drawImage ke canvas
  // gagal diam-diam (throw tanpa pesan). Tombol dikunci sampai video ini benar-benar siap.
  const [cameraReady, setCameraReady] = useState(false)

  // ── Tukar hari libur (masuk di hari libur -> pilih tanggal pengganti) ──
  const [calendarMonth, setCalendarMonth] = useState(() => serverMonthStart())
  const [calendarLoading, setCalendarLoading] = useState(false)
  // tanggal (YYYY-MM-DD) -> nama rekan SATU CABANG yang libur di tanggal itu (dari RPC, bukan tabel langsung — employee biasa tidak punya akses baca roster orang lain)
  const [dayoffCalendar, setDayoffCalendar] = useState<Record<string, string>>({})
  const [ownFutureDayOff, setOwnFutureDayOff] = useState<Set<string>>(new Set())
  // Tanggal yang tidak boleh jadi pengganti + alasannya (aturan libur yang sama dengan Ajukan
  // Libur, lihat dayoff_block_reason di migrasi 108).
  const [blockedReplacement, setBlockedReplacement] = useState<Record<string, string>>({})
  const [selectedReplacementDate, setSelectedReplacementDate] = useState<string | null>(null)
  const [swapSubmitting, setSwapSubmitting] = useState(false)
  const [swapError, setSwapError] = useState<string | null>(null)

  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // Canvas tersembunyi yang nyimpen frame MENTAH (belum ada watermark, belum di-flip) —
  // dipakai untuk render ulang tiap kali toggleFlip() dipencet, tanpa perlu ambil foto lagi.
  const rawCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const [isFlipped, setIsFlipped] = useState(false)

  useEffect(() => { fetchContext() }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => stopCamera(), [])

  // Sambungkan stream kamera ke elemen <video> SETELAH benar-benar ter-mount di DOM (step
  // berubah jadi 'camera') — pakai useEffect, bukan setTimeout, supaya tidak ada balapan waktu
  // antara video ter-mount vs stream disambungkan. Sebelumnya pakai setTimeout(fn, 0) yang
  // TIDAK menjamin video sudah ada di DOM saat itu — kalau kalah waktu, stream gagal
  // tersambung diam-diam dan macet selamanya di "Menyiapkan kamera...".
  useEffect(() => {
    if (step !== 'camera' || !streamRef.current || !videoRef.current) return
    videoRef.current.srcObject = streamRef.current
    videoRef.current.play().catch(() => { /* diabaikan — atribut autoPlay jadi fallback */ })
  }, [step])

  // Jaring pengaman: kalau 6 detik berlalu dan kamera masih belum siap (videoWidth masih 0),
  // proaktif arahkan ke tombol cadangan — jangan biarkan pengguna macet tanpa petunjuk.
  useEffect(() => {
    if (step !== 'camera') return
    const t = setTimeout(() => {
      if (videoRef.current && !videoRef.current.videoWidth) {
        showMessage('error', 'Kamera tidak kunjung siap. Coba tombol "Coba Ulang Kamera", atau langsung pakai "Pakai Kamera Bawaan HP" di bawah video.')
      }
    }, 6000)
    return () => clearTimeout(t)
  }, [step])

  async function fetchContext() {
    setLoading(true)
    // Sinkron jam server DULU -- tanggal "hari ini" di bawah (cek absen & roster) pakai jam server.
    await syncServerClock(supabase)
    const { data: emp } = await supabase
      .from('employees')
      .select('department_id, custom_check_in_time, custom_check_out_time, branches(id, name, latitude, longitude, checkin_radius_meters), departments(name), positions(name)')
      .eq('id', employeeId).single()
    const b = (emp as unknown as { branches: BranchGeo | null } | null)?.branches ?? null
    setBranch(b)
    if (mode === 'qr' && qrBranchId) {
      const { data: qb } = await supabase.from('branches')
        .select('id, name, latitude, longitude, checkin_radius_meters')
        .eq('id', qrBranchId).maybeSingle()
      setQrBranch((qb as BranchGeo | null) ?? null)
    }
    setCustomCheckIn((emp as { custom_check_in_time: string | null } | null)?.custom_check_in_time ?? null)
    setCustomCheckOut((emp as { custom_check_out_time: string | null } | null)?.custom_check_out_time ?? null)
    setDeptName((emp as unknown as { departments: { name: string } | null } | null)?.departments?.name ?? null)
    setPosName((emp as unknown as { positions: { name: string } | null } | null)?.positions?.name ?? null)

    if (emp?.department_id) {
      const { data: sched } = await supabase.from('work_schedules')
        .select('id, check_in_time, check_out_time, detect_until, allow_overtime, applies_to_dept')
        .eq('applies_to_dept', emp.department_id)
      setSchedules((sched as WorkScheduleRow[]) || [])
    }
    if (b?.id) {
      const { data: homeShifts } = await supabase.from('branch_shift_schedules')
        .select('check_in_time, check_out_time, detect_until, allow_overtime')
        .eq('branch_id', b.id).eq('is_active', true)
      setHomeBranchShifts((homeShifts as BranchShiftRow[]) || [])
    }

    const { data: att } = await supabase.from('attendances')
      .select('id, check_in, check_out, source')
      .eq('employee_id', employeeId).eq('date', serverTodayStr()).maybeSingle()
    setToday(att)

    const { data: roster } = await supabase.from('employee_roster')
      .select('is_day_off')
      .eq('employee_id', employeeId).eq('date', serverTodayStr()).maybeSingle()
    setTodayIsDayOff(roster ? roster.is_day_off : null)

    setLoading(false)
  }

  function showMessage(type: 'success' | 'error', text: string) {
    setMessage({ type, text })
    setTimeout(() => setMessage(null), 6000)
  }

  function stopCamera() {
    streamRef.current?.getTracks().forEach(t => t.stop())
    streamRef.current = null
  }

  // Sebelum kamera dibuka, tanya dulu eksplisit "ini absen masuk atau pulang?" — supaya tidak
  // membingungkan kalau karyawan tidak yakin/tidak sempat baca label tombol dengan teliti.
  function askConfirmAction() {
    // Absen pulang: cek dulu jarak waktu dari absen masuk, sebelum buka kamera — supaya kalau
    // ditolak, karyawan tidak perlu lewat proses foto dulu baru tahu ditolak di akhir.
    if (today?.check_in && !today?.check_out) {
      const minutesSinceCheckIn = (serverNow().getTime() - new Date(today.check_in).getTime()) / 60000
      if (minutesSinceCheckIn < MIN_CHECKOUT_GAP_MINUTES) {
        const sisaMenit = Math.ceil(MIN_CHECKOUT_GAP_MINUTES - minutesSinceCheckIn)
        showMessage('error', `Anda baru absen masuk ${Math.floor(minutesSinceCheckIn)} menit lalu. Absen pulang bisa dilakukan minimal ${MIN_CHECKOUT_GAP_MINUTES} menit setelah absen masuk — tunggu ${sisaMenit} menit lagi.`)
        return
      }
    }
    // Reset dari aksi sebelumnya (absen masuk & pulang dicek independen — lihat isBranchMismatch).
    setGpsFail(null)
    setIsPerbantuanAction(false)
    setBranchShifts([])
    setStep('confirm-action')
  }

  // Dipanggil dari tombol "Ya, Benar" di step confirm-action. Kalau cabang QR beda dari
  // penempatan, tanya dulu perbantuan/salah-scan sebelum lanjut ke kamera.
  function handleConfirmYes() {
    if (isBranchMismatch) {
      setStep('confirm-perbantuan')
    } else {
      startCheckin()
    }
  }

  async function choosePerbantuan() {
    setIsPerbantuanAction(true)
    if (qrBranchId) {
      const { data } = await supabase.from('branch_shift_schedules')
        .select('check_in_time, check_out_time, detect_until, allow_overtime')
        .eq('branch_id', qrBranchId).eq('is_active', true)
      setBranchShifts((data as BranchShiftRow[]) || [])
    }
    startCheckin()
  }

  function chooseSalahScan() {
    setIsPerbantuanAction(false)
    setStep('idle')
    showMessage('error', `Absen dibatalkan. Silakan scan QR cabang ${branch?.name ?? 'Anda'} yang benar.`)
  }

  function startCheckin() {
    if (todayIsDayOff && !today?.check_in) {
      setStep('confirm-swap')
      return
    }
    proceedToGeoCheckin()
  }

  // Dipisah dari startCheckin() supaya confirmSwap() bisa lanjut langsung ke GPS/kamera
  // begitu tukar libur berhasil, tanpa kena cek todayIsDayOff lagi (closure state di situ
  // masih nilai lama sesaat sebelum re-render, jadi cek ulang akan salah menganggap masih libur).
  async function proceedToGeoCheckin() {
    if (!needsGps) {
      // Absen QR di cabang yang belum diisi koordinatnya: tanpa GPS, langsung buka kamera.
      setGeo(null)
      await openCamera()
      return
    }

    const target = geoTarget
    if (target?.latitude == null || target?.longitude == null) {
      showMessage('error', 'Cabang Anda belum diaktifkan untuk absen HP. Hubungi HR.')
      return
    }
    if (!navigator.geolocation) {
      showMessage('error', 'HP/browser Anda tidak mendukung deteksi lokasi.')
      return
    }
    setStep('locating')
    const pos = await getBestPosition()
    if (!pos) {
      showMessage('error', 'Gagal mengambil lokasi GPS. Pastikan izin lokasi diaktifkan, lalu coba lagi.')
      setStep('idle')
      return
    }
    const distance = distanceMeters(pos.coords.latitude, pos.coords.longitude, target.latitude!, target.longitude!)
    const radius = target.checkin_radius_meters || 150
    const accuracy = Math.round(pos.coords.accuracy)
    const action: 'in' | 'out' = today?.check_in && !today?.check_out ? 'out' : 'in'
    const failKey = gpsFailKey(employeeId, action)
    if (distance > radius) {
      const fails = Math.max(readGpsFails(failKey), gpsFailMemRef.current) + 1
      gpsFailMemRef.current = fails
      writeGpsFails(failKey, fails)
      const base = `Terdeteksi ${Math.round(distance)}m dari ${target.name} — maksimal ${radius}m (akurasi GPS ±${accuracy}m).`
      setGpsFail(fails <= 1
        ? { stage: 'refresh', text: `${base} Kalau Anda sudah di dalam toko, tekan Refresh lalu coba absen lagi (dekat pintu/jendela lebih baik).` }
        : { stage: 'emergency', text: `${base} Masih terdeteksi di luar radius setelah refresh. Kalau Anda BENAR-BENAR sudah di toko, pakai Absen Darurat — foto & lokasi Anda akan dicek HR.`,
            pending: { lat: pos.coords.latitude, lng: pos.coords.longitude, distance, accuracy, radius, branchName: target.name } })
      setStep('idle')
      return
    }
    writeGpsFails(failKey, 0)
    gpsFailMemRef.current = 0
    setGpsFail(null)
    setGeo({ lat: pos.coords.latitude, lng: pos.coords.longitude, distance, accuracy, radius, branchName: target.name, emergency: false })
    await openCamera()
  }

  function refreshForGps() {
    window.location.reload()
  }

  // Absen Darurat: pakai bacaan GPS terakhir (di luar radius) apa adanya -- koordinat & jarak
  // aslinya tetap tersimpan, ditandai check_*_gps_emergency supaya muncul di rekap untuk dicek HR.
  async function useEmergencyCheckin() {
    const p = gpsFail?.pending
    if (!p) return
    setGpsFail(null)
    setGeo({ ...p, emergency: true })
    await openCamera()
  }

  // GPS HP butuh beberapa detik untuk "mengunci" -- bacaan pertama sering meleset puluhan meter
  // (radius absen cuma 50m). Pantau sampai akurasi <= GPS_GOOD_ACCURACY_M atau GPS_SAMPLE_MS
  // lewat, lalu pakai bacaan PALING AKURAT. null = tidak dapat lokasi sama sekali.
  function getBestPosition(): Promise<GeolocationPosition | null> {
    return new Promise(resolve => {
      let best: GeolocationPosition | null = null
      let done = false
      const finish = () => {
        if (done) return
        done = true
        navigator.geolocation.clearWatch(watchId)
        clearTimeout(timer)
        resolve(best)
      }
      const watchId = navigator.geolocation.watchPosition(
        p => {
          if (!best || p.coords.accuracy < best.coords.accuracy) best = p
          if (p.coords.accuracy <= GPS_GOOD_ACCURACY_M) finish()
        },
        () => finish(),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
      )
      const timer = setTimeout(finish, GPS_SAMPLE_MS)
    })
  }

  async function openCamera() {
    setCameraReady(false)
    // Sebagian in-app browser (WhatsApp/Instagram/aplikasi scan QR pihak ketiga, dll) tidak
    // menyediakan navigator.mediaDevices sama sekali — deteksi ini duluan supaya pesannya
    // spesifik, bukan cuma error teknis generik dari catch di bawah.
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showMessage('error', 'Browser ini tidak mendukung akses kamera (kemungkinan dibuka dari dalam aplikasi lain seperti WhatsApp/Instagram). Coba buka link ini langsung lewat Chrome atau Safari.')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false })
      streamRef.current = stream
      // Penyambungan stream ke elemen <video> ditangani oleh useEffect (lihat atas) setelah
      // step berubah jadi 'camera' dan videonya benar-benar ter-mount di DOM.
      setStep('camera')
    } catch (err) {
      // Detail error asli ditampilkan (bukan cuma pesan generik) supaya kelihatan jelas
      // penyebabnya apa — izin ditolak, kamera tidak ada, atau browser/WebView tidak
      // mendukung getUserMedia sama sekali (mediaDevices undefined, umum di in-app browser).
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      showMessage('error', `Tidak bisa mengakses kamera (${detail}). Kalau ini dibuka dari dalam aplikasi lain (WhatsApp/Instagram/dll), coba buka pakai Chrome/Safari langsung.`)
      setStep('idle')
    }
  }

  // Watermark bukti: nama, waktu, (jarak dari cabang kalau mode GPS) — menempel di gambarnya
  // sendiri. Dipakai bareng oleh jalur live-preview (takePhoto) maupun jalur cadangan kamera
  // bawaan HP (handleFileCaptured), supaya hasil akhirnya identik dari kedua jalur.
  function drawWatermark(ctx: CanvasRenderingContext2D, width: number, height: number) {
    const now = serverNow()
    const label1 = employeeName
    const label2 = `${now.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' })} ${now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB`
    const label3 = geo ? `📍 ${Math.round(geo.distance)}m dari ${geo.branchName} (±${geo.accuracy}m)${geo.emergency ? ' — ABSEN DARURAT' : ''}` :`QR Absen — ${(mode === 'qr' ? qrBranchName : branch?.name) ?? 'cabang'}`
    const label4 = geo ? `${geo.lat.toFixed(6)}, ${geo.lng.toFixed(6)}` : null
    const fontSize = Math.max(14, Math.round(width / 28))
    const lineCount = label4 ? 4 : 3
    const barHeight = Math.max(64, height * 0.12, fontSize * lineCount + 18)
    ctx.fillStyle = 'rgba(0,0,0,0.55)'
    ctx.fillRect(0, height - barHeight, width, barHeight)
    ctx.fillStyle = '#fff'
    ctx.font = `bold ${fontSize}px sans-serif`
    ctx.fillText(label1, 12, height - barHeight + fontSize + 4)
    ctx.font = `${fontSize * 0.8}px sans-serif`
    ctx.fillText(label2, 12, height - barHeight + fontSize * 2 + 6)
    ctx.fillText(label3, 12, height - barHeight + fontSize * 3 + 8)
    if (label4) ctx.fillText(label4, 12, height - barHeight + fontSize * 4 + 10)
  }

  // Simpan frame/gambar MENTAH (sebelum watermark, sebelum kemungkinan di-flip) ke canvas
  // tersembunyi — ini "sumber kebenaran" yang dipakai ulang oleh renderFinal() tiap kali
  // status flip berubah, supaya tidak perlu buka kamera/pilih file lagi cuma untuk membalik foto.
  function captureRawFrom(source: CanvasImageSource, width: number, height: number) {
    if (!rawCanvasRef.current) rawCanvasRef.current = document.createElement('canvas')
    const raw = rawCanvasRef.current
    raw.width = width
    raw.height = height
    const rctx = raw.getContext('2d')
    if (!rctx) return
    rctx.drawImage(source, 0, 0, width, height)
  }

  // Render hasil akhir dari frame mentah: flip dulu kalau diminta, BARU watermark digambar di
  // atasnya — urutan ini penting supaya teks watermark (nama/waktu/jarak) selalu kebaca normal,
  // tidak ikut kebalik walau fotonya di-flip.
  function renderFinal(flip: boolean) {
    const raw = rawCanvasRef.current
    const canvas = canvasRef.current
    if (!raw || !canvas) return
    canvas.width = raw.width
    canvas.height = raw.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.save()
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    if (flip) { ctx.translate(canvas.width, 0); ctx.scale(-1, 1) }
    ctx.drawImage(raw, 0, 0)
    ctx.restore()
    drawWatermark(ctx, canvas.width, canvas.height)

    canvas.toBlob(blob => {
      if (!blob) return
      setCapturedUrl(prev => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(blob) })
      setCapturedBlob(blob)
    }, 'image/jpeg', 0.85)
  }

  // Beberapa HP (kebanyakan laporan dari Android) menyimpan foto kamera depan dalam kondisi
  // ter-mirror — entah dari aplikasi kamera bawaan HP-nya sendiri (jalur cadangan di bawah)
  // atau dari stream kamera browser itu sendiri. Tidak ada cara yang bisa diandalkan dari kode
  // web untuk mendeteksi ini otomatis di semua HP, jadi solusinya kasih tombol balik manual di
  // preview — karyawan yang lihat fotonya kebalik tinggal pencet sekali.
  function toggleFlip() {
    const next = !isFlipped
    setIsFlipped(next)
    renderFinal(next)
  }

  function takePhoto() {
    const video = videoRef.current
    if (!video) return
    if (needsGps && !geo) return
    // Jaring pengaman: kalau video belum benar-benar siap (metadata belum termuat), videoWidth/
    // videoHeight masih 0 dan drawImage akan gagal diam-diam — kasih pesan jelas alih-alih diam.
    if (!video.videoWidth || !video.videoHeight) {
      showMessage('error', 'Kamera belum siap sepenuhnya, tunggu 1-2 detik lalu coba lagi.')
      return
    }
    try {
      captureRawFrom(video, video.videoWidth, video.videoHeight)
    } catch {
      showMessage('error', 'Gagal mengambil gambar dari kamera. Coba lagi.')
      return
    }
    setIsFlipped(false)
    renderFinal(false)
    stopCamera()
    setStep('preview')
  }

  // Jalur cadangan kalau live-preview kamera (getUserMedia) tidak jalan di HP tertentu (kelihatan
  // layar hitam terus walau izin sudah benar — beberapa Android/Chrome punya driver kamera yang
  // tidak kompatibel dengan cara ini). `capture="user"` pada input file membuka app KAMERA BAWAAN
  // HP langsung (bukan galeri) di sebagian besar browser modern, jauh lebih kompatibel karena
  // tidak bergantung ke API preview kamera berbasis web yang rewel.
  function openNativeCameraFallback() {
    fileInputRef.current?.click()
  }

  function handleFileCaptured(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = '' // reset supaya bisa pilih file yang sama lagi nanti kalau perlu
    if (!file) return
    // Sebagian browser tetap menawarkan GALERI di input ini walau ada capture="user". Foto yang
    // baru dijepret kamera umurnya hitungan detik; foto lama dari galeri ditolak supaya tidak
    // bisa absen pakai selfie kemarin/hasil edit. Sengaja jam HP vs jam HP (lastModified file
    // juga dari jam HP) -- mengubah jam HP tidak membuat foto lama jadi baru.
    if (Date.now() - file.lastModified > PHOTO_MAX_AGE_MS) {
      showMessage('error', 'Foto harus diambil langsung dari kamera saat ini juga — foto dari galeri tidak bisa dipakai.')
      return
    }
    stopCamera()

    const objUrl = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      try {
        captureRawFrom(img, img.naturalWidth, img.naturalHeight)
      } catch {
        URL.revokeObjectURL(objUrl)
        showMessage('error', 'Gagal memuat foto dari kamera.')
        return
      }
      URL.revokeObjectURL(objUrl)
      setIsFlipped(false)
      renderFinal(false)
      setStep('preview')
    }
    img.onerror = () => { URL.revokeObjectURL(objUrl); showMessage('error', 'Gagal memuat foto dari kamera.') }
    img.src = objUrl
  }

  function retakePhoto() {
    setCapturedBlob(null)
    if (capturedUrl) URL.revokeObjectURL(capturedUrl)
    setCapturedUrl(null)
    setIsFlipped(false)
    // Absen darurat: lokasi sudah dipilih sadar di luar radius -- cukup buka kamera lagi, jangan
    // ulang cek GPS (bakal gagal lagi dan memutar ulang alur Refresh/Darurat).
    if (geo?.emergency) { openCamera(); return }
    proceedToGeoCheckin()
  }

  function cancelFlow() {
    stopCamera()
    if (capturedUrl) URL.revokeObjectURL(capturedUrl)
    setCapturedBlob(null)
    setCapturedUrl(null)
    setGeo(null)
    setIsPerbantuanAction(false)
    setBranchShifts([])
    setIsFlipped(false)
    setStep('idle')
  }

  // Kalau kamera nyala tapi layarnya hitam (kadang terjadi karena kamera masih "dipegang"
  // aplikasi lain, misal aplikasi scan QR yang belum sempat lepas sepenuhnya) — matikan stream
  // lama dan minta ulang dari awal, tanpa perlu keluar dari alur absen.
  async function restartCamera() {
    stopCamera()
    setCameraReady(false)
    await openCamera()
  }

  function cancelSwapFlow() {
    setSelectedReplacementDate(null)
    setSwapError(null)
    setStep('idle')
  }

  async function openDatePicker() {
    setStep('pick-date')
    setSelectedReplacementDate(null)
    setSwapError(null)
    const month = serverMonthStart()
    setCalendarMonth(month)
    await loadCalendarMonth(month)
  }

  async function loadCalendarMonth(monthDate: Date) {
    setCalendarLoading(true)
    const from = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1)
    const to = new Date(monthDate.getFullYear(), monthDate.getMonth() + 1, 0)
    const fromStr = localDateStr(from)
    const toStr = localDateStr(to)

    // Jadwal libur rekan SATU CABANG SAJA — lewat RPC, karena employee biasa tidak punya
    // akses baca roster karyawan lain (lihat migrasi get_branch_dayoff_calendar_rpc).
    const [{ data: branchOff }, { data: ownOff }, { data: blocked }] = await Promise.all([
      supabase.rpc('get_branch_dayoff_calendar', { p_from: fromStr, p_to: toStr }),
      supabase.from('employee_roster').select('date')
        .eq('employee_id', employeeId).eq('is_day_off', true)
        .gte('date', fromStr).lte('date', toStr),
      // p_ignore_date = hari ini, karena libur hari ini yang sedang dilepas.
      supabase.rpc('get_dayoff_block_reasons', { p_employee_id: employeeId, p_from: fromStr, p_to: toStr, p_ignore_date: serverTodayStr() }),
    ])

    const map: Record<string, string> = {}
    ;(branchOff as { off_date: string; employee_names: string }[] | null)?.forEach(r => { map[r.off_date] = r.employee_names })
    setDayoffCalendar(map)
    setOwnFutureDayOff(new Set((ownOff || []).map((r: { date: string }) => r.date)))
    setBlockedReplacement(Object.fromEntries(((blocked || []) as { off_date: string; reason: string }[]).map(b => [b.off_date, b.reason])))
    setCalendarLoading(false)
  }

  function changeCalendarMonth(delta: number) {
    const next = new Date(calendarMonth.getFullYear(), calendarMonth.getMonth() + delta, 1)
    setCalendarMonth(next)
    setSelectedReplacementDate(null)
    loadCalendarMonth(next)
  }

  async function confirmSwap() {
    if (!selectedReplacementDate) return
    setSwapSubmitting(true)
    setSwapError(null)

    const nowTimeStr = wibTimeStr(serverNow())
    const sched = matchSchedule(nowTimeStr, schedules)
    if (!sched) {
      setSwapError('Jadwal kerja departemen Anda belum diatur, hubungi HR dulu.')
      setSwapSubmitting(false)
      return
    }

    const { error } = await supabase.rpc('request_day_off_swap', {
      p_employee_id: employeeId,
      p_schedule_id: sched.id,
      p_replacement_date: selectedReplacementDate,
    })
    if (error) {
      setSwapError(error.message)
      setSwapSubmitting(false)
      return
    }

    setSwapSubmitting(false)
    setSelectedReplacementDate(null)
    await fetchContext()
    proceedToGeoCheckin()
  }

  async function submitCheckin() {
    if (!capturedBlob) return
    if (needsGps && !geo) return
    setStep('uploading')

    const isCheckOut = !!today?.check_in && !today?.check_out
    const dateStr = serverTodayStr()
    const filePath = `${employeeId}/${dateStr}-${isCheckOut ? 'out' : 'in'}-${serverNow().getTime()}.jpg`

    const { error: uploadErr } = await supabase.storage.from('attendance-photos').upload(filePath, capturedBlob, { contentType: 'image/jpeg' })
    if (uploadErr) {
      showMessage('error', 'Gagal mengunggah foto: ' + uploadErr.message)
      setStep('preview')
      return
    }
    const { data: pub } = supabase.storage.from('attendance-photos').getPublicUrl(filePath)
    const photoUrl = pub.publicUrl

    // Jam absen pakai JAM SERVER, bukan jam HP (jam HP bisa dimundurkan/dimajukan untuk
    // menghindari telat / menambah lembur). Diambil SETELAH upload foto supaya sedekat mungkin
    // dengan saat disimpan. DB tetap memaksa check_in/check_out = now() (trigger migr 113) --
    // ini supaya hitungan lembur & jam di pesan sukses juga ikut jam server.
    const now = await syncServerClock(supabase)
    if (!now) {
      showMessage('error', 'Gagal mengambil jam server. Periksa koneksi internet, lalu coba lagi.')
      setStep('preview')
      return
    }
    const nowIso = now.toISOString()
    const nowTimeStr = wibTimeStr(now)

    // Cabang aktual tempat scan ini terjadi — beda dari cabang penempatan kalau perbantuan.
    // Selalu diisi (bukan cuma saat mismatch) supaya konsisten & gampang direkap nanti.
    const eventBranchId = mode === 'qr' ? (qrBranchId ?? branch?.id ?? null) : (branch?.id ?? null)
    const perbantuanSuffix = isPerbantuanAction && qrBranchName ? ` (Perbantuan di ${qrBranchName})` : ''
    const geoSuffix = geo ? ` 📍 ${Math.round(geo.distance)} m dari ${geo.branchName}.${geo.emergency ? ' Tercatat sebagai ABSEN DARURAT — foto akan dicek HR.' : ''}` : ''

    if (isCheckOut && today) {
      // LEMBUR selalu ikut jadwal kerja KARYAWAN SENDIRI — termasuk saat perbantuan di cabang
      // lain. Lembur artinya "kerja melewati jam normal ORANGNYA", jadi jam tutup & hak lembur
      // (allow_overtime) melekat ke karyawan, bukan ke cabang tempat dia membantu. Contoh nyata:
      // Markas Petshop tutup 21:00, tapi orang yang jam kerjanya sampai 17:00 kalau bantu di sana
      // sampai 19:00 tetap dihitung lembur 2 jam — dihitung dari jam tutupnya SENDIRI (17:00),
      // bukan dari jam tutup Markas (21:00) yang akan menghapus lemburnya. TELAT beda aturannya:
      // telat tetap ikut cabang host (branchShifts), dihitung di jalur absen MASUK di bawah.
      // PENTING: shift dideteksi dari jam ABSEN MASUK tadi (today.check_in), BUKAN jam sekarang/
      // pulang -- detect_until itu konsepnya "jam masuk paling lambat untuk shift ini", tidak ada
      // artinya dicocokkan ke jam pulang (hampir selalu sudah lewat detect_until shift manapun,
      // hasilnya selalu jatuh ke shift TERAKHIR yang detect_until-nya null, salah shift).
      const checkInTimeStr = wibTimeStr(new Date(today.check_in!))
      const sched = resolveHomeSchedule(checkInTimeStr, schedules, homeBranchShifts, customCheckIn, customCheckOut)
      // Sama seperti trigger DB: Team Gudang tidak pernah dapat lembur, Helper di cabang Gudang
      // juga tidak (dicek dari cabang PENEMPATAN karyawan, bukan cabang tempat scan/perbantuan).
      const otExcluded = deptName === 'Team Gudang' || (posName === 'Helper' && branch?.name === 'Gudang')
      const overtimeHours = otExcluded ? 0 : calcOvertimeHours(nowTimeStr, sched)
      const { error } = await supabase.from('attendances').update({
        check_out: nowIso,
        overtime_hours: overtimeHours,
        check_out_photo_url: photoUrl,
        check_out_lat: geo?.lat ?? null,
        check_out_lng: geo?.lng ?? null,
        check_out_distance_m: geo ? Math.round(geo.distance) : null,
        check_out_branch_id: eventBranchId,
        check_out_gps_emergency: !!geo?.emergency,
      }).eq('id', today.id)
      if (error) { showMessage('error', 'Gagal mencatat absen pulang: ' + error.message); setStep('preview'); return }
      showMessage('success', `Absen pulang tercatat jam ${now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' })}.${geoSuffix}${perbantuanSuffix}`)
    } else {
      const sched = isPerbantuanAction
        ? matchSchedule(nowTimeStr, branchShifts)
        : resolveHomeSchedule(nowTimeStr, schedules, homeBranchShifts, customCheckIn, customCheckOut)
      const lateMinutes = calcLateMinutes(nowTimeStr, sched)
      const { error } = await supabase.from('attendances').insert({
        employee_id: employeeId,
        date: dateStr,
        check_in: nowIso,
        late_minutes: lateMinutes,
        overtime_hours: 0,
        status: 'present',
        source: mode === 'qr' ? 'qr' : 'mobile',
        notes: (mode === 'qr' ? 'Absen QR' : 'Absen HP') + perbantuanSuffix,
        check_in_photo_url: photoUrl,
        check_in_lat: geo?.lat ?? null,
        check_in_lng: geo?.lng ?? null,
        check_in_distance_m: geo ? Math.round(geo.distance) : null,
        check_in_branch_id: eventBranchId,
        check_in_gps_emergency: !!geo?.emergency,
      })
      if (error) { showMessage('error', 'Gagal mencatat absen masuk: ' + error.message); setStep('preview'); return }
      const jamStr = now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' })
      // Sengaja TIDAK menyebut apakah telat ini kena potongan atau masuk toleransi -- supaya
      // ambang toleransi absen QR (lihat lib/lateTolerance.ts) tidak jadi "target" yang bisa
      // sengaja dimanfaatkan karyawan untuk telat aman tiap hari. Rincian potongan sesungguhnya
      // tetap bisa dilihat karyawan sendiri lewat menu Aturan Potongan Gaji / slip gaji.
      if (lateMinutes <= 0) {
        showMessage('success', `Absen masuk tercatat jam ${jamStr}.${geoSuffix}${perbantuanSuffix}`)
      } else {
        showMessage('success', `Absen masuk tercatat jam ${jamStr} — telat ${lateMinutes} menit.${geoSuffix}${perbantuanSuffix}`)
      }
    }

    if (capturedUrl) URL.revokeObjectURL(capturedUrl)
    setCapturedBlob(null)
    setCapturedUrl(null)
    setGeo(null)
    setStep('idle')
    await fetchContext()
    try {
      const alerts = await fetchAlphaAlerts(supabase, employeeId)
      setShowAlphaReminder(alerts.some(a => a.actionable))
    } catch {
      // Gagal diam-diam -- jangan sampai ganggu alur absen utama gara-gara pengecekan tambahan ini.
    }
    try {
      const incomplete = await fetchIncompleteCheckouts(supabase, employeeId)
      setShowCheckoutReminder(incomplete.some(c => c.actionable))
    } catch {
      // Gagal diam-diam, sama seperti pengecekan Alpha di atas.
    }
    try {
      const otAlerts = await fetchOvertimeClaimAlerts(supabase, employeeId)
      setShowOvertimeReminder(otAlerts.some(a => a.actionable))
    } catch {
      // Gagal diam-diam, sama seperti pengecekan Alpha di atas.
    }
    try {
      const lateAlerts = await fetchLateClarificationAlerts(supabase, employeeId)
      setShowLateReminder(lateAlerts.some(a => a.actionable))
    } catch {
      // Gagal diam-diam, sama seperti pengecekan Alpha di atas.
    }
    onDone?.()
  }

  if (loading) return null
  // Mode GPS: kalau cabang belum diaktifkan (belum ada lat/lng), jangan tampilkan apa-apa —
  // fingerprint tetap jalan seperti biasa. Mode QR tidak butuh lat/lng sama sekali.
  if (mode === 'gps' && (!branch?.latitude || !branch?.longitude)) return null

  const ownSource = mode === 'qr' ? 'qr' : 'mobile'
  const alreadyDoneToday = !!today?.check_in && !!today?.check_out
  const blockedByOtherSource = !!today && today.source !== ownSource && !alreadyDoneToday
  const isDayOffToday = !!todayIsDayOff && !today?.check_in
  const nextAction: 'in' | 'out' | null = alreadyDoneToday || blockedByOtherSource ? null : today?.check_in ? 'out' : 'in'

  // Kalender bulan yang sedang dilihat, dirender jadi grid Minggu—Sabtu.
  const calYear = calendarMonth.getFullYear()
  const calMonthIdx = calendarMonth.getMonth()
  const daysInMonth = new Date(calYear, calMonthIdx + 1, 0).getDate()
  const firstWeekday = new Date(calYear, calMonthIdx, 1).getDay()
  const calCells: (number | null)[] = [...Array(firstWeekday).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)]
  // Kotak "lokasi terverifikasi" di layar kamera & pratinjau: jarak ke toko dibanding batas
  // radius, plus bar visual -- supaya karyawan tahu posisinya aman sebelum kirim absen.
  const locationBadge = geo && (geo.emergency ? (
    <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2">
      <div className="flex items-center justify-between text-sm">
        <span className="font-semibold text-amber-800">🚨 Absen Darurat</span>
        <span className="text-xs text-amber-700">akurasi GPS ±{geo.accuracy} m</span>
      </div>
      <p className="text-xs text-amber-800 mt-0.5">
        Terdeteksi <strong>{Math.round(geo.distance)} m</strong> dari {geo.branchName} (batas {geo.radius} m). Pastikan wajah & suasana toko terlihat jelas di foto — HR akan mengecek.
      </p>
    </div>
  ) : (
    <div className="rounded-lg border border-green-200 bg-green-50 px-3 py-2">
      <div className="flex items-center justify-between text-sm">
        <span className="font-semibold text-green-800">📍 Lokasi terverifikasi</span>
        <span className="text-xs text-green-700">akurasi GPS ±{geo.accuracy} m</span>
      </div>
      <p className="text-xs text-green-800 mt-0.5">
        <strong>{Math.round(geo.distance)} m</strong> dari {geo.branchName} — batas {geo.radius} m
      </p>
      <div className="mt-1.5 h-1.5 rounded-full bg-green-100 overflow-hidden">
        <div className="h-full rounded-full bg-green-500" style={{ width: `${Math.min(100, Math.max(4, (geo.distance / geo.radius) * 100))}%` }} />
      </div>
    </div>
  ))

  const now0 = serverMonthStart()
  const atOrBeforeCurrentMonth = calYear < now0.getFullYear() || (calYear === now0.getFullYear() && calMonthIdx <= now0.getMonth())

  return (
    <div className="bg-white rounded-xl shadow-sm border-2 border-blue-200 p-5 mb-6">
      <div className="flex items-center justify-between mb-1">
        <h2 className="text-base font-bold text-slate-800">{mode === 'qr' ? '📷 Absen QR' : '📍 Absen Sekarang'}</h2>
        <span className="text-[11px] px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 font-medium">{mode === 'qr' ? `Cabang ${qrBranchName || branch?.name || ''}` : 'via HP'}</span>
      </div>
      <p className="text-xs text-slate-500 mb-3">
        {needsGps
          ? `Wajib berada dalam radius ${geoTarget?.checkin_radius_meters}m dari ${geoTarget?.name} (lokasi/GPS HP harus aktif). Foto wajib diambil langsung dari kamera saat itu juga.`
          : 'Foto wajib diambil langsung dari kamera saat itu juga.'}
      </p>

      {message && (
        <div className={`p-3 mb-3 rounded-lg border text-sm ${message.type === 'success' ? 'bg-green-50 border-green-200 text-green-700' : 'bg-red-50 border-red-200 text-red-700'}`}>
          {message.text}
        </div>
      )}

      {showAlphaReminder && (
        <Link href="/portal" className="block p-3 mb-3 rounded-lg border-2 border-red-400 bg-red-50 text-sm hover:bg-red-100 transition">
          <p className="font-bold text-red-800">🔴 Ada catatan ALPHA yang belum diklarifikasi!</p>
          <p className="text-red-700 mt-0.5">Ketuk di sini untuk buka Portal Saya dan klarifikasi sekarang — batas waktunya cuma 2 hari.</p>
        </Link>
      )}

      {showCheckoutReminder && (
        <Link href="/portal" className="block p-3 mb-3 rounded-lg border-2 border-amber-400 bg-amber-50 text-sm hover:bg-amber-100 transition">
          <p className="font-bold text-amber-800">🟡 Ada absen pulang yang belum lengkap!</p>
          <p className="text-amber-700 mt-0.5">Ketuk di sini untuk buka Portal Saya dan ajukan klarifikasi lupa absen pulang.</p>
        </Link>
      )}

      {showOvertimeReminder && (
        <Link href="/portal" className="block p-3 mb-3 rounded-lg border-2 border-purple-400 bg-purple-50 text-sm hover:bg-purple-100 transition">
          <p className="font-bold text-purple-800">🕗 Ada lembur belum diklaim!</p>
          <p className="text-purple-700 mt-0.5">Upload foto kertas lembur di Portal Saya paling lama 3 hari sejak tanggal lembur, atau hangus tidak dibayar.</p>
        </Link>
      )}

      {showLateReminder && (
        <Link href="/portal" className="block p-3 mb-3 rounded-lg border-2 border-orange-400 bg-orange-50 text-sm hover:bg-orange-100 transition">
          <p className="font-bold text-orange-800">⏱️ Ada keterlambatan lebih dari 30 menit yang belum dijelaskan!</p>
          <p className="text-orange-700 mt-0.5">Ketuk di sini untuk jelaskan kendalanya di Portal Saya — HR bisa beri kompensasi kalau memang ada alasan yang masuk akal.</p>
        </Link>
      )}

      {alreadyDoneToday && (
        <p className="text-sm text-green-700 bg-green-50 border border-green-200 rounded-lg px-3 py-2">✓ Absen masuk & pulang hari ini sudah lengkap.</p>
      )}
      {blockedByOtherSource && (
        <p className="text-sm text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
          Absen hari ini sudah tercatat lewat {
            today?.source === 'fingerprint' ? 'mesin fingerprint'
            : today?.source === 'manual' ? 'input manual'
            : today?.source === 'qr' ? 'Absen QR'
            : 'Absen HP'
          }.
        </p>
      )}
      {isDayOffToday && step === 'idle' && (
        <p className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3">
          ℹ️ Hari ini terjadwal <strong>LIBUR</strong> menurut jadwal Anda. Kalau tetap absen masuk, Anda akan diminta memilih tanggal pengganti.
        </p>
      )}

      {step === 'idle' && nextAction && gpsFail && (
        <div className={`p-3 mb-3 rounded-lg border text-sm ${gpsFail.stage === 'refresh' ? 'bg-red-50 border-red-200 text-red-700' : 'bg-amber-50 border-amber-300 text-amber-800'}`}>
          <p>{gpsFail.text}</p>
          {gpsFail.stage === 'refresh' ? (
            <button onClick={refreshForGps}
              className="mt-2 w-full py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-lg text-sm font-semibold transition">
              🔄 Refresh
            </button>
          ) : (
            <button onClick={useEmergencyCheckin}
              className="mt-2 w-full py-2.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-sm font-semibold transition">
              🚨 Absen Darurat
            </button>
          )}
        </div>
      )}
      {step === 'idle' && nextAction && gpsFail?.stage !== 'refresh' && (
        <button onClick={askConfirmAction}
          className="w-full py-3 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg shadow-sm transition">
          {nextAction === 'in' ? '📸 Absen Masuk' : '📸 Absen Pulang'}
        </button>
      )}
      {step === 'confirm-action' && nextAction && (
        <div className="space-y-3">
          <div className="text-center py-2">
            <p className="text-sm text-slate-500 mb-1">Konfirmasi dulu, ini absen apa?</p>
            <p className={`text-xl font-bold ${nextAction === 'in' ? 'text-green-700' : 'text-blue-700'}`}>
              {nextAction === 'in' ? '🟢 ABSEN MASUK' : '🔵 ABSEN PULANG'}
            </p>
            <p className="text-xs text-slate-400 mt-1">{employeeName} — {serverNow().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB</p>
          </div>
          <div className="flex gap-2">
            <button onClick={() => setStep('idle')} className="flex-1 py-2 border border-slate-300 text-slate-600 rounded-lg text-sm font-medium hover:bg-slate-50">Batal</button>
            <button onClick={handleConfirmYes}
              className={`flex-1 py-2 text-white rounded-lg text-sm font-semibold transition ${nextAction === 'in' ? 'bg-green-600 hover:bg-green-700' : 'bg-blue-600 hover:bg-blue-700'}`}>
              Ya, Benar
            </button>
          </div>
        </div>
      )}
      {step === 'confirm-perbantuan' && (
        <div className="space-y-3">
          <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5">
            QR ini untuk cabang <strong>{qrBranchName}</strong>, tapi Anda terdaftar di cabang lain. Apakah Anda sedang perbantuan di cabang ini?
          </div>
          <div className="flex flex-col gap-2">
            <button onClick={choosePerbantuan}
              className="w-full py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold transition">
              Ya, saya sedang perbantuan di {qrBranchName}
            </button>
            <button onClick={chooseSalahScan}
              className="w-full py-2.5 border border-slate-300 text-slate-600 rounded-lg text-sm font-medium hover:bg-slate-50 transition">
              Bukan, saya salah scan — harusnya di cabang saya sendiri
            </button>
          </div>
        </div>
      )}
      {step === 'confirm-swap' && (
        <div className="space-y-3">
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2.5">
            🛑 Hari ini terjadwal <strong>LIBUR</strong> sesuai jadwal Anda. Yakin ingin tetap masuk kerja hari ini? Kalau lanjut, Anda perlu pilih tanggal pengganti untuk libur Anda.
          </p>
          <div className="flex gap-2">
            <button onClick={cancelSwapFlow} className="flex-1 py-2 border border-slate-300 text-slate-600 rounded-lg text-sm font-medium hover:bg-slate-50">Batal, Tetap Libur</button>
            <button onClick={openDatePicker} className="flex-1 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-sm font-semibold">Ya, Saya Masuk</button>
          </div>
        </div>
      )}
      {step === 'pick-date' && (
        <div className="space-y-3">
          <p className="text-xs text-slate-500">Pilih tanggal pengganti untuk libur Anda hari ini. Tanggal dengan tanda menunjukkan rekan satu cabang yang sudah libur di hari itu. Tanggal abu-abu tidak bisa dipilih (sudah lewat, cabang penuh, atau jatah libur/weekend periode itu habis).</p>
          <div className="flex items-center justify-between">
            <button type="button" onClick={() => changeCalendarMonth(-1)} disabled={atOrBeforeCurrentMonth}
              className="px-2 py-1 text-slate-500 hover:text-slate-800 disabled:opacity-30 disabled:cursor-not-allowed">◀</button>
            <span className="text-sm font-semibold text-slate-700">
              {calendarMonth.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })}
            </span>
            <button type="button" onClick={() => changeCalendarMonth(1)} className="px-2 py-1 text-slate-500 hover:text-slate-800">▶</button>
          </div>
          {calendarLoading ? (
            <div className="text-center py-6 text-sm text-slate-400">Memuat kalender...</div>
          ) : (
            <div className="grid grid-cols-7 gap-1 text-center">
              {['M','S','S','R','K','J','S'].map((d, i) => (
                <div key={i} className="text-[10px] font-semibold text-slate-400 py-1">{d}</div>
              ))}
              {calCells.map((day, i) => {
                if (day === null) return <div key={`b${i}`} />
                const dateStr = localDateStr(new Date(calYear, calMonthIdx, day))
                const isPast = dateStr <= serverTodayStr()
                const isOwnOff = ownFutureDayOff.has(dateStr)
                const colleagueNames = dayoffCalendar[dateStr]
                const isSelected = selectedReplacementDate === dateStr
                const blockedReason = !isPast && !isOwnOff ? blockedReplacement[dateStr] : undefined
                const disabled = isPast || isOwnOff || !!blockedReason
                return (
                  <button key={dateStr} type="button" disabled={disabled}
                    onClick={() => setSelectedReplacementDate(dateStr)}
                    title={blockedReason ?? (colleagueNames ? `Libur: ${colleagueNames}` : undefined)}
                    className={`relative aspect-square rounded-lg text-xs flex items-center justify-center transition
                      ${disabled ? 'text-slate-300 cursor-not-allowed' : 'hover:bg-blue-50 text-slate-700'}
                      ${isSelected ? 'bg-blue-600 text-white hover:bg-blue-600 font-semibold' : ''}
                      ${isOwnOff ? 'bg-slate-100' : ''}`}>
                    {day}
                    {colleagueNames && !isSelected && (
                      <span className="absolute bottom-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-amber-500" />
                    )}
                  </button>
                )
              })}
            </div>
          )}
          {selectedReplacementDate && (
            <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
              Tanggal pengganti: <strong>{new Date(selectedReplacementDate + 'T00:00:00').toLocaleDateString('id-ID', { weekday: 'long', day: '2-digit', month: 'long' })}</strong>
              {dayoffCalendar[selectedReplacementDate] ? <> — rekan yang sudah libur: {dayoffCalendar[selectedReplacementDate]}</> : ' — belum ada rekan cabang yang libur di tanggal ini'}
            </p>
          )}
          {swapError && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{swapError}</p>}
          <div className="flex gap-2">
            <button onClick={cancelSwapFlow} disabled={swapSubmitting} className="flex-1 py-2 border border-slate-300 text-slate-600 rounded-lg text-sm font-medium hover:bg-slate-50 disabled:opacity-50">Batal</button>
            <button onClick={confirmSwap} disabled={!selectedReplacementDate || swapSubmitting}
              className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold disabled:opacity-50">
              {swapSubmitting ? 'Menyimpan...' : 'Pilih & Lanjut Absen'}
            </button>
          </div>
        </div>
      )}
      {step === 'locating' && (
        <div className="text-center py-4 text-sm text-slate-500">📍 Mendeteksi lokasi Anda... (maks. 8 detik, tetap diam di tempat)</div>
      )}
      {step === 'camera' && (
        <div className="space-y-3">
          {locationBadge}
          {/* Cermin cuma di tampilan LIVE ini (CSS saja) supaya terasa natural seperti ngaca —
              tidak memengaruhi foto yang benar-benar diambil (drawImage ke canvas selalu baca
              data mentah kamera, efek CSS di sini tidak ikut kebawa ke hasil fotonya). */}
          <video ref={videoRef} autoPlay playsInline muted onLoadedMetadata={() => setCameraReady(true)}
            className="w-full rounded-lg bg-slate-900 aspect-[3/4] object-cover [transform:scaleX(-1)]" />
          <p className="text-[11px] text-slate-400 text-center">
            Layar kamera hitam/tidak muncul gambar? <button type="button" onClick={restartCamera} className="text-blue-600 hover:underline font-medium">Coba Ulang Kamera</button>
            {' '}atau{' '}
            <button type="button" onClick={openNativeCameraFallback} className="text-blue-600 hover:underline font-medium">Pakai Kamera Bawaan HP</button>
          </p>
          <div className="flex gap-2">
            <button onClick={cancelFlow} className="flex-1 py-2 border border-slate-300 text-slate-600 rounded-lg text-sm font-medium hover:bg-slate-50">Batal</button>
            <button onClick={takePhoto} disabled={!cameraReady}
              className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold disabled:opacity-50 disabled:cursor-not-allowed">
              {cameraReady ? 'Ambil Foto' : 'Menyiapkan kamera...'}
            </button>
          </div>
        </div>
      )}
      {(step === 'preview' || step === 'uploading') && capturedUrl && (
        <div className="space-y-3">
          {locationBadge}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={capturedUrl} alt="Pratinjau foto absen" className="w-full rounded-lg aspect-[3/4] object-cover" />
          <p className="text-xs text-center text-slate-500">
            Fotonya kebalik/mirror (misal tulisan di baju terbaca terbalik)?{' '}
            <button type="button" onClick={toggleFlip} disabled={step === 'uploading'} className="text-blue-600 hover:underline font-medium disabled:opacity-50">
              🔄 {isFlipped ? 'Kembalikan Seperti Semula' : 'Balik Foto Ini'}
            </button>
          </p>
          <div className="flex gap-2">
            <button onClick={retakePhoto} disabled={step === 'uploading'} className="flex-1 py-2 border border-slate-300 text-slate-600 rounded-lg text-sm font-medium hover:bg-slate-50 disabled:opacity-50">Ambil Ulang</button>
            <button onClick={submitCheckin} disabled={step === 'uploading'} className="flex-1 py-2 bg-green-600 hover:bg-green-700 text-white rounded-lg text-sm font-semibold disabled:opacity-50">
              {step === 'uploading' ? 'Mengirim...' : 'Kirim Absen'}
            </button>
          </div>
        </div>
      )}
      <canvas ref={canvasRef} className="hidden" />
      <input ref={fileInputRef} type="file" accept="image/*" capture="user" className="hidden" onChange={handleFileCaptured} />
    </div>
  )
}
