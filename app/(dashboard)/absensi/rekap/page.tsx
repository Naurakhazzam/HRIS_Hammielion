'use client'

import { useState, useEffect, useRef } from 'react'
import { createClient } from '@/lib/supabase/client'
import { triggerDailyPhotoCleanup } from '@/lib/photoCleanup'
import { triggerDailyAlphaDetection } from '@/lib/alphaDetection'
import { triggerDailyLongAbsenceDeactivation } from '@/lib/longAbsenceDeactivation'
import { usePhotoLightbox } from '@/components/PhotoLightbox'
import { localDateStr } from '@/lib/date'

const MONTHS = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember']

// filterMonth ("YYYY-MM") di halaman ini artinya "periode yang BERAKHIR di bulan itu" (26 bulan
// sebelumnya s/d 25 bulan itu) -- lihat getPeriodLabel. Jadi default-nya TIDAK BOLEH cuma bulan
// kalender sekarang: kalau hari ini sudah tanggal 26 ke atas, periode yang sedang berjalan itu
// berakhir bulan DEPAN, bukan bulan ini -- salah default bikin HR pertama buka langsung lihat
// periode yang sudah lewat/selesai, bukan yang sedang berjalan.
function getDefaultPeriodFilter(): string {
  const now = new Date()
  let endMonth = now.getMonth() + 1
  let endYear = now.getFullYear()
  if (now.getDate() >= 26) {
    endMonth += 1
    if (endMonth > 12) { endMonth = 1; endYear += 1 }
  }
  return `${endYear}-${String(endMonth).padStart(2, '0')}`
}

type Branch = { id: string; name: string }
type Department = { id: string; name: string }
// Baris "Libur" sintetis dari employee_roster (bukan attendances sungguhan) -- dipakai di mode
// "semua karyawan" (tanpa filter Karyawan) supaya yang sedang libur roster ikut tampil jelas,
// bukan cuma diam-diam hilang dari daftar seolah tidak ada datanya sama sekali.
type DayOffRow = {
  employee_id: string; date: string
  employees: { full_name: string; branch_id: string; department_id: string; branches: { name: string } | null; departments: { name: string } | null } | null
}
type Employee = { id: string; full_name: string; branch_id: string; department_id: string; join_date: string | null; custom_check_in_time: string | null; custom_check_out_time: string | null }
type WorkSchedule = { id: string; name: string; check_in_time: string; check_out_time: string; detect_until: string | null; applies_to_dept: string }
// Titik GPS saat absen QR/HP -- dibuka di Google Maps supaya HR bisa cek lokasi absen sebenarnya.
function MapPin({ lat, lng, distance, label }: { lat: number | null; lng: number | null; distance: number | null; label: string }) {
  if (lat == null || lng == null) return null
  return (
    <a href={`https://www.google.com/maps?q=${lat},${lng}`} target="_blank" rel="noopener noreferrer"
      className="ml-1 text-slate-400 hover:text-blue-600"
      title={`Lihat lokasi ${label} di peta${distance != null ? ` (${Math.round(distance)} m dari cabang)` : ''}`}>📍</a>
  )
}

type Attendance = {
  id: string; date: string; check_in: string | null; check_out: string | null
  late_minutes: number; overtime_hours: number; status: string; notes: string | null
  source: string; check_in_photo_url: string | null; check_out_photo_url: string | null
  check_in_lat: number | null; check_in_lng: number | null; check_in_distance_m: number | null
  check_out_lat: number | null; check_out_lng: number | null; check_out_distance_m: number | null
  // Absen Darurat GPS (migr 124): absen di luar radius setelah refresh -- foto wajib dicek HR.
  check_in_gps_emergency: boolean; check_out_gps_emergency: boolean
  employees: { full_name: string; branch_id: string; department_id: string; custom_check_in_time: string | null; custom_check_out_time: string | null; late_penalty_applicable: boolean; branches: { name: string }; departments: { name: string } }
}

const STATUS_LABEL: { [k: string]: string } = { present:'Hadir', absent:'Alpha', sick:'Sakit', sick_doc:'Sakit+Surat', permission:'Izin', leave:'Libur', sudden_permission:'Izin Mendadak' }
const STATUS_COLOR: { [k: string]: string } = {
  present:'bg-green-100 text-green-800', absent:'bg-red-100 text-red-800',
  sick:'bg-blue-100 text-blue-800', sick_doc:'bg-blue-100 text-blue-800', permission:'bg-yellow-100 text-yellow-800', leave:'bg-slate-100 text-slate-600',
  sudden_permission:'bg-orange-100 text-orange-800'
}
// Baris dengan notes "Belum Masuk (Training)" atau "Resign" ditampilkan khusus
function getStatusDisplay(att: { status: string; notes: string | null }) {
  if (att.status === 'absent' && att.notes === 'Belum Masuk (Training)') {
    return { label: 'Belum Masuk (Training)', color: 'bg-purple-100 text-purple-700' }
  }
  if (att.status === 'permission' && att.notes === 'Resign') {
    return { label: 'Resign', color: 'bg-rose-100 text-rose-700' }
  }
  return { label: STATUS_LABEL[att.status] ?? att.status, color: STATUS_COLOR[att.status] ?? 'bg-purple-100 text-purple-800' }
}

type EditLog = {
  id: string
  created_at: string
  reason: string
  old_check_in: string | null; old_check_out: string | null
  old_status: string; old_late_minutes: number; old_overtime_hours: number
  new_check_in: string | null; new_check_out: string | null
  new_status: string; new_late_minutes: number; new_overtime_hours: number
  editor: { full_name: string } | null
}

export default function RekapAbsensiPage() {
  const supabase = createClient()
  const { openLightbox } = usePhotoLightbox()
  const [attendances, setAttendances] = useState<Attendance[]>([])
  const [dayOffRows, setDayOffRows] = useState<DayOffRow[]>([])
  // Penanda permintaan terbaru — supaya kalau beberapa filter diganti cepat berturut-turut,
  // hasil dari permintaan LAMA yang kebetulan selesai belakangan tidak menimpa hasil yang baru.
  const fetchSeq = useRef(0)
  const [branches, setBranches] = useState<Branch[]>([])
  const [departments, setDepartments] = useState<Department[]>([])
  const [employees, setEmployees] = useState<Employee[]>([])
  const [schedules, setSchedules] = useState<WorkSchedule[]>([])
  // Jadwal shift CABANG (branch_shift_schedules) -- dipakai bareng getScheduleForAtt() supaya
  // form Edit manual di sini menyarankan Menit Telat yang SAMA dengan yang sebenarnya dihitung
  // trigger DB (calc_attendance_times) & Absen HP (resolveHomeSchedule), bukan cuma jadwal
  // departemen generik. Sebelumnya cuma pakai departemen -- itu yang bikin form ini menyarankan
  // angka salah untuk cabang yang punya jadwal sendiri (Raja Petshop/Markas Petshop/dst), lalu
  // kalau HR sempat menyentuh field Jam Masuk lagi setelah koreksi manual, angka salah itu
  // menimpa balik koreksinya.
  const [branchSchedules, setBranchSchedules] = useState<{ branch_id: string; check_in_time: string; check_out_time: string; detect_until: string | null }[]>([])
  const [loading, setLoading] = useState(true)
  const [filterMonth, setFilterMonth] = useState(getDefaultPeriodFilter())
  const [filterBranch, setFilterBranch] = useState('')
  const [filterDept, setFilterDept] = useState('')
  const [filterEmployee, setFilterEmployee] = useState('')
  const [showForm, setShowForm] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)

  // ── Role user ──
  const [myRole, setMyRole] = useState('')
  const [myUserId, setMyUserId] = useState('')
  const [myEmployeeId, setMyEmployeeId] = useState<string | null>(null)

  // ── Modal Edit universal (menggantikan editModal lama) ──
  const [editModal, setEditModal] = useState<Attendance | null>(null)
  const [editForm, setEditForm] = useState({
    check_in: '', check_out: '', status: 'present',
    late_minutes: 0, overtime_hours: 0, reason: ''
  })
  // Jadwal (dept atau Jam Kerja Khusus) yang berlaku untuk baris yang sedang diedit —
  // dipakai untuk hitung ulang Menit Telat otomatis saat Jam Masuk diubah di modal.
  const [editSchedule, setEditSchedule] = useState<WorkSchedule | null>(null)
  const [editSaving, setEditSaving] = useState(false)
  const [editLogs, setEditLogs] = useState<EditLog[]>([])
  const [loadingLogs, setLoadingLogs] = useState(false)

  const [absenModal, setAbsenModal] = useState(false)
  const [absenForm, setAbsenForm] = useState({ employee_id: '', date: '', status: 'absent', notes: '' })
  const [absenSaving, setAbsenSaving] = useState(false)
  const [formBranchId, setFormBranchId] = useState('')

  // ── Multi-select & Bulk Edit ──
  type BulkItem = { employeeId: string; date: string }
  const [selectedRows, setSelectedRows] = useState<Map<string, BulkItem>>(new Map())
  const [bulkModal, setBulkModal]       = useState(false)
  const [bulkKet, setBulkKet]           = useState('leave')
  const [bulkSaving, setBulkSaving]     = useState(false)
  const [bulkJamMasuk, setBulkJamMasuk]   = useState('')
  const [bulkJamPulang, setBulkJamPulang] = useState('')
  const [bulkCatatan, setBulkCatatan]     = useState('')
  const [formData, setFormData] = useState({ employee_id:'', date:localDateStr(new Date()), check_in:'', check_out:'', status:'present', notes:'' })

  // Peringatan "lupa absen pulang" — sebelumnya tidak ada cara HR tahu ini kecuali cek manual
  // satu-satu. Cuma tampilkan hari-hari SEBELUM hari ini (bukan hari ini, karena karyawan
  // yang belum pulang hari ini kemungkinan masih bekerja, belum tentu lupa).
  type IncompleteRow = { id: string; date: string; check_in: string; employee_id: string; employees: { full_name: string } }
  const [incompleteCheckouts, setIncompleteCheckouts] = useState<IncompleteRow[]>([])

  // Klarifikasi Alpha yang menunggu review HR -- muncul dari deteksi otomatis "tidak absen
  // sama sekali" (lihat lib/alphaDetection.ts + RPC detect_unexplained_absences).
  type AlphaClarificationRow = {
    id: string; attendance_id: string; employee_id: string; date: string
    requested_type: string; reason: string; document_url: string | null; created_at: string
    employees: { full_name: string } | null
  }
  const [alphaClarifications, setAlphaClarifications] = useState<AlphaClarificationRow[]>([])
  const [alphaReviewingId, setAlphaReviewingId] = useState<string | null>(null)
  const [alphaRejectId, setAlphaRejectId] = useState<string | null>(null)
  const [alphaRejectNote, setAlphaRejectNote] = useState('')

  // Klarifikasi "Lupa Absen Pulang" yang menunggu review HR -- beda precondition dari Alpha
  // (attendance status='present', check_out null), jadi tabel & RPC-nya terpisah (lihat
  // lib/checkoutClarification.ts + migrasi checkout_clarifications).
  type CheckoutClarificationRow = {
    id: string; attendance_id: string; employee_id: string; date: string; reason: string; created_at: string
    employees: { full_name: string } | null
  }
  const [checkoutClarifications, setCheckoutClarifications] = useState<CheckoutClarificationRow[]>([])
  const [checkoutReviewingId, setCheckoutReviewingId] = useState<string | null>(null)
  const [checkoutRejectId, setCheckoutRejectId] = useState<string | null>(null)
  const [checkoutRejectNote, setCheckoutRejectNote] = useState('')

  // Klaim Lembur (foto kertas lembur) yang menunggu review -- approve/reject HANYA boleh Owner
  // (ditegakkan juga di RPC review_overtime_claim), HR cuma bisa lihat untuk awareness.
  type OvertimeClaimRow = {
    id: string; attendance_id: string; employee_id: string; date: string
    overtime_hours_detected: number; photo_url: string; created_at: string
    employees: { full_name: string } | null
  }
  const [overtimeClaims, setOvertimeClaims] = useState<OvertimeClaimRow[]>([])
  const [overtimeReviewingId, setOvertimeReviewingId] = useState<string | null>(null)
  const [overtimeRejectId, setOvertimeRejectId] = useState<string | null>(null)
  const [overtimeRejectNote, setOvertimeRejectNote] = useState('')

  // Foto klaim lembur per baris absensi (apapun statusnya -- pending/disetujui/ditolak), supaya
  // ikon foto di tabel Rekap Absensi tetap bisa dibuka lagi kapan saja, tidak cuma selama masih
  // pending di kotak ungu di atas. Kunci by attendance_id -- kalau sebuah hari diklaim ulang
  // (ditolak lalu "Ajukan Lagi"), ambil klaim yang paling baru.
  const [overtimePhotoMap, setOvertimePhotoMap] = useState<Record<string, { photo_url: string; status: string }>>({})

  // Klarifikasi Telat >30 menit yang menunggu review -- disetujui berarti potongan telat hari
  // itu dihapuskan (kompensasi). Lihat lib/lateClarification.ts + migrasi late_clarifications.
  type LateClarificationRow = {
    id: string; attendance_id: string; employee_id: string; date: string; late_minutes: number; reason: string; created_at: string
    employees: { full_name: string } | null
  }
  const [lateClarifications, setLateClarifications] = useState<LateClarificationRow[]>([])
  const [lateReviewingId, setLateReviewingId] = useState<string | null>(null)
  const [lateRejectId, setLateRejectId] = useState<string | null>(null)
  const [lateRejectNote, setLateRejectNote] = useState('')

  useEffect(() => { fetchReferenceData(); fetchMyRole(); fetchIncompleteCheckouts(); fetchAlphaClarifications(); fetchCheckoutClarifications(); fetchOvertimeClaims(); fetchLateClarifications(); triggerDailyPhotoCleanup(); triggerDailyAlphaDetection(); triggerDailyLongAbsenceDeactivation() }, [])
  useEffect(() => { fetchAttendances(); setSelectedRows(new Map()) }, [filterMonth, filterBranch, filterDept, filterEmployee])
  // Kalau karyawan yang sedang dipilih jadi tidak termasuk lagi setelah Cabang/Departemen
  // diganti, kosongkan lagi pilihannya — supaya tidak nyangkut ke karyawan di luar cakupan filter.
  useEffect(() => {
    if (filterEmployee && !employees.some(e =>
      e.id === filterEmployee && (!filterBranch || e.branch_id === filterBranch) && (!filterDept || e.department_id === filterDept)
    )) {
      setFilterEmployee('')
    }
  }, [filterBranch, filterDept])

  async function fetchMyRole() {
    const { data: { user } } = await supabase.auth.getUser()
    if (user) {
      setMyUserId(user.id)
      const { data } = await supabase.from('users').select('role, employee_id').eq('id', user.id).single()
      if (data) { setMyRole(data.role); setMyEmployeeId(data.employee_id ?? null) }
    }
  }

  async function fetchReferenceData() {
    const [bRes,dRes,eRes,sRes,bsRes] = await Promise.all([
      supabase.from('branches').select('id,name').order('name'),
      supabase.from('departments').select('id,name').order('name'),
      supabase.from('employees').select('id,full_name,branch_id,department_id,join_date,custom_check_in_time,custom_check_out_time').eq('is_active',true).order('full_name'),
      supabase.from('work_schedules').select('id,name,check_in_time,check_out_time,detect_until,applies_to_dept'),
      supabase.from('branch_shift_schedules').select('branch_id,check_in_time,check_out_time,detect_until').eq('is_active', true),
    ])
    if (bRes.data) setBranches(bRes.data)
    if (dRes.data) setDepartments(dRes.data)
    if (eRes.data) setEmployees(eRes.data)
    if (sRes.data) setSchedules(sRes.data)
    if (bsRes.data) setBranchSchedules(bsRes.data)
  }

  async function fetchIncompleteCheckouts() {
    const todayStr = localDateStr(new Date())
    const from = new Date(); from.setDate(from.getDate() - 14)
    const { data } = await supabase.from('attendances')
      .select('id,date,check_in,employee_id,employees(full_name)')
      .not('check_in', 'is', null)
      .is('check_out', null)
      .lt('date', todayStr)
      .gte('date', localDateStr(from))
      .order('date', { ascending: false })
      .limit(30)
    setIncompleteCheckouts((data as unknown as IncompleteRow[]) || [])
  }

  async function fetchAlphaClarifications() {
    const { data } = await supabase.from('alpha_clarifications')
      .select('id,attendance_id,employee_id,date,requested_type,reason,document_url,created_at,employees!alpha_clarifications_employee_id_fkey(full_name)')
      .eq('status', 'pending')
      .order('created_at')
    setAlphaClarifications((data as unknown as AlphaClarificationRow[]) || [])
  }

  async function reviewAlpha(id: string, approve: boolean, rejectionNote?: string) {
    setAlphaReviewingId(id)
    const { error } = await supabase.rpc('review_alpha_clarification', {
      p_id: id, p_reviewed_by: myEmployeeId, p_approve: approve, p_rejection_note: rejectionNote || null,
    })
    if (error) {
      showMsg('error', 'Gagal memproses klarifikasi: ' + error.message)
    } else {
      showMsg('success', approve ? 'Klarifikasi disetujui, status absensi diperbarui.' : 'Klarifikasi ditolak, tetap tercatat Alpha.')
      setAlphaRejectId(null); setAlphaRejectNote('')
      fetchAlphaClarifications()
      fetchAttendances()
    }
    setAlphaReviewingId(null)
  }

  async function fetchCheckoutClarifications() {
    const { data } = await supabase.from('checkout_clarifications')
      .select('id,attendance_id,employee_id,date,reason,created_at,employees!checkout_clarifications_employee_id_fkey(full_name)')
      .eq('status', 'pending')
      .order('created_at')
    setCheckoutClarifications((data as unknown as CheckoutClarificationRow[]) || [])
  }

  async function reviewCheckout(id: string, approve: boolean, rejectionNote?: string) {
    setCheckoutReviewingId(id)
    const { error } = await supabase.rpc('review_checkout_clarification', {
      p_id: id, p_reviewed_by: myEmployeeId, p_approve: approve, p_rejection_note: rejectionNote || null,
    })
    if (error) {
      showMsg('error', 'Gagal memproses klarifikasi: ' + error.message)
    } else {
      showMsg('success', approve ? 'Klarifikasi disetujui, denda Rp5.000 ditambahkan.' : 'Klarifikasi ditolak.')
      setCheckoutRejectId(null); setCheckoutRejectNote('')
      fetchCheckoutClarifications()
      fetchIncompleteCheckouts()
      fetchAttendances()
    }
    setCheckoutReviewingId(null)
  }

  async function fetchOvertimeClaims() {
    const { data } = await supabase.from('overtime_claims')
      .select('id,attendance_id,employee_id,date,overtime_hours_detected,photo_url,created_at,employees!overtime_claims_employee_id_fkey(full_name)')
      .eq('status', 'pending')
      .order('created_at')
    setOvertimeClaims((data as unknown as OvertimeClaimRow[]) || [])
  }

  async function reviewOvertime(id: string, approve: boolean, rejectionNote?: string) {
    setOvertimeReviewingId(id)
    const { error } = await supabase.rpc('review_overtime_claim', {
      p_id: id, p_reviewed_by: myEmployeeId, p_approve: approve, p_rejection_note: rejectionNote || null,
    })
    if (error) {
      showMsg('error', 'Gagal memproses klaim: ' + error.message)
    } else {
      showMsg('success', approve ? 'Klaim lembur disetujui, sudah bisa dihitung di slip gaji.' : 'Klaim lembur ditolak.')
      setOvertimeRejectId(null); setOvertimeRejectNote('')
      fetchOvertimeClaims()
      fetchAttendances()
    }
    setOvertimeReviewingId(null)
  }

  async function fetchLateClarifications() {
    const { data } = await supabase.from('late_clarifications')
      .select('id,attendance_id,employee_id,date,late_minutes,reason,created_at,employees!late_clarifications_employee_id_fkey(full_name)')
      .eq('status', 'pending')
      .order('created_at')
    setLateClarifications((data as unknown as LateClarificationRow[]) || [])
  }

  async function reviewLate(id: string, approve: boolean, rejectionNote?: string) {
    setLateReviewingId(id)
    const { error } = await supabase.rpc('review_late_clarification', {
      p_id: id, p_reviewed_by: myEmployeeId, p_approve: approve, p_rejection_note: rejectionNote || null,
    })
    if (error) {
      showMsg('error', 'Gagal memproses klarifikasi: ' + error.message)
    } else {
      showMsg('success', approve ? 'Disetujui, potongan telat hari itu dihapuskan.' : 'Klarifikasi ditolak, potongan telat tetap berlaku.')
      setLateRejectId(null); setLateRejectNote('')
      fetchLateClarifications()
      fetchAttendances()
    }
    setLateReviewingId(null)
  }

  // Semua panel klarifikasi (Alpha/Lupa Absen Pulang/Lembur/Telat) cuma dimuat SEKALI saat
  // halaman pertama dibuka (useEffect on-mount) -- kalau tab ini sudah lama terbuka sebelum
  // karyawan mengirim klarifikasi baru, panelnya tidak otomatis update. Tombol ini muat ulang
  // keempatnya sekaligus tanpa perlu reload seluruh halaman.
  async function refreshAllClarificationPanels() {
    await Promise.all([
      fetchAlphaClarifications(),
      fetchCheckoutClarifications(),
      fetchOvertimeClaims(),
      fetchLateClarifications(),
    ])
    showMsg('success', 'Panel klarifikasi diperbarui.')
  }

  // Periode filter di halaman ini pakai siklus tanggal 26–25 (lihat getPeriodLabel), jadi
  // tanggal 26-31 masuk periode BULAN BERIKUTNYA — hitung dulu supaya baris yang dituju
  // benar-benar muncul di tabel setelah "Lihat" diklik.
  function jumpToIncomplete(row: IncompleteRow) {
    const d = new Date(row.date + 'T00:00:00')
    const day = d.getDate()
    const target = new Date(d.getFullYear(), d.getMonth() + (day >= 26 ? 1 : 0), 1)
    setFilterEmployee(row.employee_id)
    setFilterMonth(`${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}`)
  }

  async function fetchAttendances() {
    const mySeq = ++fetchSeq.current
    setLoading(true)

    let periodFrom = '', periodTo = ''
    if (filterMonth) {
      const p = filterMonth.split('-'); const y=parseInt(p[0]); const m=parseInt(p[1])
      const pad = (n: number) => String(n).padStart(2,'0')
      const pm=m===1?12:m-1; const py=m===1?y-1:y
      periodFrom = py+'-'+pad(pm)+'-26'; periodTo = y+'-'+pad(m)+'-25'
    }

    let q = supabase.from('attendances')
      .select('id,date,check_in,check_out,late_minutes,overtime_hours,status,notes,source,check_in_photo_url,check_out_photo_url,check_in_lat,check_in_lng,check_in_distance_m,check_out_lat,check_out_lng,check_out_distance_m,check_in_gps_emergency,check_out_gps_emergency,employees!inner(full_name,branch_id,department_id,custom_check_in_time,custom_check_out_time,late_penalty_applicable,branches(name),departments(name))')
      .order('date', { ascending: true })
    if (periodFrom) q = q.gte('date', periodFrom).lte('date', periodTo)
    if (filterBranch) q = q.eq('employees.branch_id', filterBranch)
    if (filterDept) q = q.eq('employees.department_id', filterDept)
    if (filterEmployee) q = q.eq('employee_id', filterEmployee)

    // Mode "semua karyawan" (tanpa filter satu orang): ambil juga baris libur roster, supaya
    // yang sedang libur ikut tampil jelas -- bukan cuma diam-diam hilang dari daftar. Mode per
    // karyawan tidak butuh ini karena sudah punya fallback "Libur" sendiri per tanggal kosong.
    let dq = filterEmployee ? null : supabase.from('employee_roster')
      .select('employee_id,date,employees!inner(full_name,branch_id,department_id,branches(name),departments(name))')
      .eq('is_day_off', true)
      .order('date', { ascending: true })
    if (dq && periodFrom) dq = dq.gte('date', periodFrom).lte('date', periodTo)
    if (dq && filterBranch) dq = dq.eq('employees.branch_id', filterBranch)
    if (dq && filterDept) dq = dq.eq('employees.department_id', filterDept)

    const [{ data, error }, dayOffRes] = await Promise.all([q, dq ?? Promise.resolve({ data: [], error: null })])
    // Kalau ada filter lain yang berubah (dan fetch baru sudah jalan) sebelum request ini
    // selesai, jangan timpa state dengan hasil yang sudah basi ini.
    if (mySeq !== fetchSeq.current) return
    if (error) showMsg('error','Gagal memuat: '+error.message)
    else setAttendances((data as unknown as Attendance[])||[])
    setDayOffRows((dayOffRes.data as unknown as DayOffRow[]) || [])

    // Foto klaim lembur (apapun status reviewnya) untuk baris-baris yang baru dimuat -- biar
    // ikon foto di tabel bisa dibuka lagi meski klaimnya sudah lama di-ACC/ditolak, bukan cuma
    // selama masih pending di kotak ungu. RLS overtime_claims cuma izinkan hr/owner baca, jadi
    // untuk role lain (mis. finance) query ini diam-diam balik kosong -- ikonnya cuma tidak
    // muncul, bukan error.
    const attIds = ((data as any[]) || []).map(a => a.id)
    if (attIds.length > 0) {
      const { data: claimRows } = await supabase.from('overtime_claims')
        .select('attendance_id, photo_url, status, created_at')
        .in('attendance_id', attIds)
        .order('created_at', { ascending: true })
      if (mySeq !== fetchSeq.current) return
      const photoMap: Record<string, { photo_url: string; status: string }> = {}
      // Urut ascending lalu ditimpa terus -- baris terakhir yang menang otomatis jadi klaim
      // paling baru (penting untuk kasus "Ajukan Lagi" setelah ditolak).
      ;(claimRows || []).forEach((c: any) => { photoMap[c.attendance_id] = { photo_url: c.photo_url, status: c.status } })
      setOvertimePhotoMap(photoMap)
    } else {
      setOvertimePhotoMap({})
    }

    setLoading(false)
  }

  function showMsg(type: 'success'|'error', text: string) {
    setMessage({ type, text }); setTimeout(()=>setMessage(null),5000)
  }

  // ── Multi-select helpers ──────────────────────────────────────────────────
  function toggleRow(key: string, item: BulkItem) {
    setSelectedRows(prev => {
      const next = new Map(prev)
      if (next.has(key)) next.delete(key)
      else next.set(key, item)
      return next
    })
  }

  function toggleSelectAll() {
    if (!filterEmployee) return
    const emp = employees.find(e => e.id === filterEmployee)
    const allDates = generatePeriodDates().filter(d => !emp?.join_date || d >= emp.join_date)
    if (selectedRows.size === allDates.length) {
      setSelectedRows(new Map())
    } else {
      const next = new Map<string, BulkItem>()
      allDates.forEach(d => next.set(`${filterEmployee}|${d}`, { employeeId: filterEmployee, date: d }))
      setSelectedRows(next)
    }
  }

  // Tandai "Resign" di absensi = karyawan berhenti mulai tanggal itu. Tanggal Terakhir Bekerja
  // (employees.last_working_date) diisi H-1 dari tanggal resign paling awal, supaya slip gaji
  // menghitung pro-rata & hari sesudahnya tidak dipotong sebagai tidak hadir (migrasi 112).
  async function applyResignDates(resignDatesByEmp: Map<string, string[]>): Promise<string | null> {
    for (const [empId, dates] of resignDatesByEmp) {
      if (dates.length === 0) continue
      const first = [...dates].sort()[0]
      const d = new Date(first + 'T00:00:00'); d.setDate(d.getDate() - 1)
      const lastWorking = localDateStr(d)
      const { data: cur } = await supabase.from('employees').select('last_working_date').eq('id', empId).maybeSingle()
      const existing = (cur as { last_working_date: string | null } | null)?.last_working_date
      if (existing && existing <= lastWorking) continue
      const { error } = await supabase.from('employees').update({ last_working_date: lastWorking }).eq('id', empId)
      if (error) return error.message
    }
    return null
  }

  async function handleBulkSave() {
    setBulkSaving(true)
    const items = Array.from(selectedRows.values())
    const isPresent = bulkKet === 'present'
    const upsertData = items.map(item => ({
      employee_id:    item.employeeId,
      date:           item.date,
      check_in:       isPresent && bulkJamMasuk  ? new Date(item.date+'T'+bulkJamMasuk+':00+07:00').toISOString()  : null,
      check_out:      isPresent && bulkJamPulang ? new Date(item.date+'T'+bulkJamPulang+':00+07:00').toISOString() : null,
      late_minutes:   0,
      overtime_hours: 0,
      status:         bulkKet === 'resign' ? 'permission' : bulkKet,
      notes:          bulkKet === 'resign' ? 'Resign' : (isPresent ? bulkCatatan.trim() : null),
    }))

    // Batch per 50 baris
    for (let i = 0; i < upsertData.length; i += 50) {
      const chunk = upsertData.slice(i, i + 50)
      const { error } = await supabase.from('attendances').upsert(chunk, { onConflict: 'employee_id,date' })
      if (error) { showMsg('error', 'Gagal: ' + error.message); setBulkSaving(false); return }
    }
    if (bulkKet === 'resign') {
      const byEmp = new Map<string, string[]>()
      items.forEach(it => byEmp.set(it.employeeId, [...(byEmp.get(it.employeeId) ?? []), it.date]))
      const err = await applyResignDates(byEmp)
      if (err) { showMsg('error', 'Absen tersimpan, tapi gagal mengisi Tanggal Terakhir Bekerja: ' + err); setBulkSaving(false); return }
    }

    showMsg('success', `${items.length} hari berhasil diupdate.`)
    setSelectedRows(new Map())
    setBulkModal(false)
    fetchAttendances()
    setBulkSaving(false)
  }
  // Konversi UTC ISO string → jam WIB "HH:MM" (UTC+7)
  function toWIBTime(iso: string | null): string | null {
    if (!iso) return null
    const wib = new Date(new Date(iso).getTime() + 7 * 60 * 60 * 1000)
    return `${String(wib.getUTCHours()).padStart(2,'0')}:${String(wib.getUTCMinutes()).padStart(2,'0')}`
  }
  // Deteksi shift berdasarkan jam masuk WIB aktual + detect_until. Prioritas: Jam Kerja Khusus
  // pribadi > Jadwal Shift Cabang (kalau cabangnya sudah diatur sendiri) > jadwal departemen
  // generik -- HARUS selalu sama persis dengan prioritas di trigger DB calc_attendance_times()
  // & resolveHomeSchedule (AbsenSekarang.tsx), supaya form edit manual ini tidak pernah
  // menyarankan angka yang beda dari yang sebenarnya berlaku.
  function sortByDetectUntil<T extends { detect_until: string | null }>(list: T[]): T[] {
    return [...list].sort((a, b) => {
      if (!a.detect_until && !b.detect_until) return 0
      if (!a.detect_until) return 1
      if (!b.detect_until) return -1
      return a.detect_until.localeCompare(b.detect_until)
    })
  }
  function getScheduleForAtt(
    checkInIso: string | null, deptId: string, branchId: string | null,
    custom?: { custom_check_in_time: string | null; custom_check_out_time: string | null } | null
  ): WorkSchedule | null {
    const ciWIB = checkInIso ? toWIBTime(checkInIso) : null
    let detected: WorkSchedule | null = null

    const bs = branchId ? branchSchedules.filter(s => s.branch_id === branchId) : []
    if (bs.length > 0) {
      const sortedBs = sortByDetectUntil(bs)
      const matched = !ciWIB ? sortedBs[0] : (sortedBs.find(s => !s.detect_until || ciWIB <= s.detect_until.substring(0,5)) ?? sortedBs[sortedBs.length - 1])
      if (matched) {
        detected = { id: 'branch-' + matched.branch_id, name: 'Jadwal Cabang', check_in_time: matched.check_in_time, check_out_time: matched.check_out_time, detect_until: matched.detect_until, applies_to_dept: deptId }
      }
    }

    if (!detected) {
      const ds = schedules.filter(s => s.applies_to_dept === deptId)
      if (ds.length === 1) {
        detected = ds[0]
      } else if (ds.length > 1) {
        const sorted = sortByDetectUntil(ds)
        detected = !ciWIB ? sorted[0] : (sorted.find(s => !s.detect_until || ciWIB <= s.detect_until.substring(0,5)) ?? sorted[sorted.length - 1])
      }
    }

    if (custom && (custom.custom_check_in_time || custom.custom_check_out_time)) {
      return {
        id: 'custom', name: 'Jadwal Khusus',
        check_in_time:  custom.custom_check_in_time  ?? detected?.check_in_time  ?? '',
        check_out_time: custom.custom_check_out_time ?? detected?.check_out_time ?? '',
        detect_until: null, applies_to_dept: deptId,
      }
    }
    return detected
  }
  function fmtTime(t: string|null|undefined): string { return t?t.substring(0,5):'—' }
  // Ikon foto klaim lembur di samping jam lembur -- warnanya beda per status klaim supaya HR
  // langsung tahu tanpa buka foto dulu: hijau = sudah disetujui, kuning = masih pending, merah =
  // ditolak (foto tetap bisa dibuka untuk arsip/pengecekan ulang).
  function OvertimePhotoIcon({ attendanceId }: { attendanceId: string }) {
    const claim = overtimePhotoMap[attendanceId]
    if (!claim) return null
    const colorClass = claim.status === 'approved' ? 'text-emerald-500 hover:text-emerald-700'
      : claim.status === 'rejected' ? 'text-red-400 hover:text-red-600'
      : 'text-amber-500 hover:text-amber-700'
    const statusLabel = claim.status === 'approved' ? 'disetujui' : claim.status === 'rejected' ? 'ditolak' : 'menunggu review'
    return (
      <button type="button" onClick={() => openLightbox(claim.photo_url, 'Foto kertas lembur')}
        className={`ml-1 ${colorClass}`} title={`Lihat foto kertas lembur (${statusLabel})`}>📎</button>
    )
  }
  function timeToMinutes(t: string): number {
    const [h, m] = t.substring(0, 5).split(':').map(Number)
    return h * 60 + m
  }
  // Hitung menit telat dari jam masuk WIB ("HH:MM") terhadap jadwal yang berlaku
  // (Jam Kerja Khusus kalau diaktifkan, kalau tidak pakai jadwal departemen).
  function computeLateMinutes(checkInWIB: string, sched: WorkSchedule | null): number {
    if (!sched || !checkInWIB) return 0
    return Math.max(0, timeToMinutes(checkInWIB) - timeToMinutes(sched.check_in_time))
  }
  // Tampilkan waktu dalam WIB — eksplisit agar tidak bergantung timezone browser
  const fmtTs = (iso: string|null) => iso ? new Date(iso).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Jakarta'}) : '-'

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); setSubmitting(true)
    if (!formData.employee_id) { showMsg('error','Pilih karyawan.'); setSubmitting(false); return }
    // Absen HP jadi jalur default untuk status hadir — kalau admin input manual, wajib ada
    // alasan (HP rusak, tidak ada sinyal, dll) supaya ada jejak kenapa tidak lewat HP.
    if (formData.status === 'present' && !formData.notes.trim()) { showMsg('error','Isi dulu alasan input manual.'); setSubmitting(false); return }
    // Jam diinput WIB → simpan UTC dengan offset +07:00
    const ci = formData.check_in ? new Date(formData.date+'T'+formData.check_in+':00+07:00').toISOString() : null
    const co = formData.check_out ? new Date(formData.date+'T'+formData.check_out+':00+07:00').toISOString() : null
    const { error } = await supabase.from('attendances').insert([{ employee_id:formData.employee_id, date:formData.date, check_in:ci, check_out:co, late_minutes:0, overtime_hours:0, status:formData.status, notes:formData.notes||null, source:'manual' }])
    if (error) showMsg('error', error.code==='23505'?'Data tanggal ini sudah ada.':'Gagal: '+error.message)
    else { showMsg('success','Absensi disimpan.'); setShowForm(false); setFormData({employee_id:'',date:localDateStr(new Date()),check_in:'',check_out:'',status:'present',notes:''}); fetchAttendances() }
    setSubmitting(false)
  }

  async function handleSaveAbsen(e: React.FormEvent) {
    e.preventDefault()
    if (!absenForm.employee_id||!absenForm.date) { showMsg('error','Lengkapi data.'); return }
    setAbsenSaving(true)
    const saveStatus = absenForm.status === 'resign' ? 'permission' : absenForm.status
    const saveNotes  = absenForm.status === 'resign' ? 'Resign' : (absenForm.notes || null)
    const { error } = await supabase.from('attendances').upsert(
      { employee_id:absenForm.employee_id, date:absenForm.date, check_in:null, check_out:null, late_minutes:0, overtime_hours:0, status:saveStatus, notes:saveNotes },
      { onConflict:'employee_id,date' }
    )
    if (error) { showMsg('error','Gagal: '+error.message); setAbsenSaving(false); return }
    if (absenForm.status === 'resign') {
      const err = await applyResignDates(new Map([[absenForm.employee_id, [absenForm.date]]]))
      if (err) { showMsg('error', 'Keterangan tersimpan, tapi gagal mengisi Tanggal Terakhir Bekerja: ' + err); setAbsenSaving(false); return }
    }
    showMsg('success','Keterangan disimpan.'); setAbsenModal(false); fetchAttendances()
    setAbsenSaving(false)
  }

  function openEditModal(att: Attendance) {
    const toTime = (iso: string | null) => {
      if (!iso) return ''
      // UTC → WIB (UTC+7) eksplisit
      const wib = new Date(new Date(iso).getTime() + 7 * 60 * 60 * 1000)
      return `${String(wib.getUTCHours()).padStart(2,'0')}:${String(wib.getUTCMinutes()).padStart(2,'0')}`
    }
    const checkInWIB = toTime(att.check_in)
    const deptId = (att.employees as any)?.department_id
    const branchId = (att.employees as any)?.branch_id ?? null
    const sched = getScheduleForAtt(att.check_in, deptId, branchId, att.employees)
    setEditModal(att)
    setEditSchedule(sched)
    setEditForm({
      check_in: checkInWIB,
      check_out: toTime(att.check_out),
      status: att.status,
      // Dihitung ulang dari jadwal yang berlaku SEKARANG (termasuk Jam Kerja Khusus), bukan
      // dipakai apa adanya dari angka lama — supaya begitu Jam Kerja Khusus diaktifkan/diubah,
      // membuka & menyimpan entri ini otomatis membawa keterlambatan yang sudah benar.
      late_minutes: computeLateMinutes(checkInWIB, sched),
      overtime_hours: Number(att.overtime_hours),
      reason: ''
    })
    fetchEditLogs(att.id)
  }

  async function fetchEditLogs(attendanceId: string) {
    setLoadingLogs(true)
    setEditLogs([])
    const { data } = await supabase
      .from('attendance_edit_logs')
      .select('*')
      .eq('attendance_id', attendanceId)
      .order('created_at', { ascending: false })

    if (data && data.length > 0) {
      // Ambil user_id → employee_id dari tabel users
      const userIds = [...new Set(data.map((d: any) => d.edited_by_user_id))]
      const { data: users } = await supabase
        .from('users')
        .select('id, employee_id')
        .in('id', userIds)

      const empIds = (users || []).map((u: any) => u.employee_id).filter(Boolean)
      const { data: emps } = await supabase.from('employees').select('id, full_name').in('id', empIds)

      const empMap: Record<string, string> = {}
      ;(emps || []).forEach((e: any) => { empMap[e.id] = e.full_name })

      const userEmpMap: Record<string, string> = {}
      ;(users || []).forEach((u: any) => { userEmpMap[u.id] = empMap[u.employee_id] ?? 'Unknown' })

      const logs: EditLog[] = data.map((d: any) => ({
        ...d,
        editor: { full_name: userEmpMap[d.edited_by_user_id] ?? 'Unknown' }
      }))
      setEditLogs(logs)
    } else {
      setEditLogs([])
    }
    setLoadingLogs(false)
  }

  async function handleEditSave(e: React.FormEvent) {
    e.preventDefault()
    if (!editModal) return
    if (!editForm.reason.trim()) { showMsg('error', 'Wajib isi alasan perubahan.'); return }
    setEditSaving(true)

    // Jam diinput WIB → simpan UTC dengan offset +07:00
    const newCi = editForm.check_in ? new Date(editModal.date + 'T' + editForm.check_in + ':00+07:00').toISOString() : null
    const newCo = editForm.check_out ? new Date(editModal.date + 'T' + editForm.check_out + ':00+07:00').toISOString() : null

    // Update attendance
    const { error } = await supabase.from('attendances').update({
      check_in: newCi,
      check_out: newCo,
      status: editForm.status,
      late_minutes: editForm.late_minutes,
      overtime_hours: editForm.overtime_hours,
    }).eq('id', editModal.id)

    if (error) { showMsg('error', 'Gagal: ' + error.message); setEditSaving(false); return }

    // Simpan log
    await supabase.from('attendance_edit_logs').insert({
      attendance_id: editModal.id,
      edited_by_user_id: myUserId,
      old_check_in: editModal.check_in,
      old_check_out: editModal.check_out,
      old_status: editModal.status,
      old_late_minutes: editModal.late_minutes,
      old_overtime_hours: editModal.overtime_hours,
      new_check_in: newCi,
      new_check_out: newCo,
      new_status: editForm.status,
      new_late_minutes: editForm.late_minutes,
      new_overtime_hours: editForm.overtime_hours,
      reason: editForm.reason.trim(),
    })

    showMsg('success', 'Absensi berhasil diperbarui.')
    setEditModal(null)
    fetchAttendances()
    fetchIncompleteCheckouts()
    setEditSaving(false)
  }

  // Daftar pilihan dropdown Karyawan ikut menyempit sesuai filter Cabang/Departemen yang sedang aktif
  const employeeOptions = employees.filter(e =>
    (!filterBranch || e.branch_id === filterBranch) && (!filterDept || e.department_id === filterDept)
  )

  // Exclude record "Belum Masuk (Training)" lama & tanggal sebelum join_date dari semua hitungan
  const selectedEmpJoinDate = filterEmployee ? (employees.find(e => e.id === filterEmployee)?.join_date ?? null) : null
  const validAtts = attendances.filter(a => {
    if (a.status === 'absent' && a.notes === 'Belum Masuk (Training)') return false
    if (selectedEmpJoinDate && a.date < selectedEmpJoinDate) return false
    return true
  })

  // Karyawan dengan late_penalty_applicable=false (mis. Saepulloh -- dikecualikan total dari
  // aturan telat karena bug jadwal cabang) tidak boleh ikut menaikkan angka kartu ini, walau
  // late_minutes mentah tetap tersimpan di attendances untuk keperluan lain.
  const totalTelat  = validAtts.reduce((s,a)=> a.employees?.late_penalty_applicable === false ? s : s+(a.late_minutes??0),0)
  const excludedTelat = validAtts.reduce((s,a)=> a.employees?.late_penalty_applicable === false ? s+(a.late_minutes??0) : s,0)
  const totalLembur = Math.round(validAtts.reduce((s,a)=>s+Number(a.overtime_hours??0),0) * 100) / 100
  const totalHadir  = validAtts.filter(a=>a.status==='present').length
  const totalAlpha  = validAtts.filter(a=>a.status==='absent').length
  const totalSakit  = validAtts.filter(a=>a.status==='sick' || a.status==='sick_doc').length
  const totalIzinDB  = validAtts.filter(a=>a.status==='permission').length
  const totalLiburDB = validAtts.filter(a=>a.status==='leave').length
  const formEmps = formBranchId ? employees.filter(e=>e.branch_id===formBranchId) : employees

  // Format jelas "26 Agustus – 25 September 2026" (bukan ISO mentah) supaya HR tidak salah
  // paham periode mana yang sedang dilihat — terutama saat lintas tahun (Januari = 26 Des tahun
  // lalu s/d 25 Jan tahun ini, dua tahun berbeda dalam satu label).
  const getPeriodLabel = () => {
    if (!filterMonth) return ''
    const p=filterMonth.split('-'); const y=parseInt(p[0]); const m=parseInt(p[1])
    const pm=m===1?12:m-1; const py=m===1?y-1:y
    const startLabel = `26 ${MONTHS[pm-1]}${py!==y ? ' '+py : ''}`
    const endLabel = `25 ${MONTHS[m-1]} ${y}`
    return `${startLabel} – ${endLabel}`
  }

  // Generate semua tanggal dalam periode (26 bulan lalu s/d 25 bulan ini)
  const generatePeriodDates = (): string[] => {
    if (!filterMonth) return []
    const p=filterMonth.split('-'); const y=parseInt(p[0]); const m=parseInt(p[1])
    const pm=m===1?12:m-1; const py=m===1?y-1:y
    const start = new Date(py, pm-1, 26)
    const end   = new Date(y,  m-1,  25)
    const dates: string[] = []
    const cur = new Date(start)
    const pad = (n: number) => String(n).padStart(2, '0')
    while (cur <= end) {
      dates.push(`${cur.getFullYear()}-${pad(cur.getMonth()+1)}-${pad(cur.getDate())}`)
      cur.setDate(cur.getDate()+1)
    }
    return dates
  }

  // Buat map date → attendance untuk lookup cepat
  const attendanceByDate = attendances.reduce((map, att) => {
    const key = att.date
    if (!map[key]) map[key] = []
    map[key].push(att)
    return map
  }, {} as Record<string, Attendance[]>)

  // Hitung hari kosong (auto-libur) jika filter karyawan aktif
  const emptyDays  = filterEmployee
    ? generatePeriodDates().filter(d => {
        if (selectedEmpJoinDate && d < selectedEmpJoinDate) return false  // sebelum bergabung
        return !(attendanceByDate[d]?.length > 0)
      }).length
    : 0
  const autoLibur  = Math.min(emptyDays, 4)
  const autoIzin   = Math.max(emptyDays - 4, 0)
  const totalLibur = totalLiburDB + autoLibur
  const totalIzin  = totalIzinDB + autoIzin

  return (
    <div>
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-800 mb-1">Rekap Absensi</h1>
          <p className="text-sm text-slate-500">Pantau kehadiran harian dan hitung keterlambatan/lembur.</p>
        </div>
        <div className="flex gap-2">
          <button onClick={refreshAllClarificationPanels} title="Panel klarifikasi (Alpha/Lupa Absen/Lembur/Telat) cuma dimuat sekali saat halaman dibuka -- pencet ini untuk cek klarifikasi baru tanpa reload seluruh halaman."
            className="border border-slate-300 text-slate-600 hover:bg-slate-50 px-3 py-2 rounded-lg text-sm font-medium transition shadow-sm">🔄 Refresh Klarifikasi</button>
          <button onClick={()=>{setAbsenModal(true);setAbsenForm({employee_id:filterEmployee||'',date:localDateStr(new Date()),status:'absent',notes:''})}} className="bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition shadow-sm">Keterangan Tidak Hadir</button>
          <button onClick={()=>setShowForm(!showForm)} className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition shadow-sm">{showForm?'Batal':'+ Input Hadir Manual'}</button>
        </div>
      </div>

      {message && <div className={`p-4 mb-6 rounded-lg border ${message.type==='success'?'bg-green-50 border-green-200 text-green-700':'bg-red-50 border-red-200 text-red-700'}`}>{message.text}</div>}

      {incompleteCheckouts.length > 0 && (
        <div className="mb-6 bg-amber-50 border border-amber-200 rounded-xl p-4">
          <p className="text-sm font-semibold text-amber-800 mb-2">⚠️ {incompleteCheckouts.length} absen belum ada jam pulang (14 hari terakhir)</p>
          <div className="flex flex-wrap gap-2">
            {incompleteCheckouts.map(row => (
              <button key={row.id} onClick={() => jumpToIncomplete(row)}
                className="text-xs px-2.5 py-1.5 bg-white border border-amber-300 rounded-lg text-amber-800 hover:bg-amber-100 transition">
                {row.employees?.full_name} — {new Date(row.date + 'T00:00:00').toLocaleDateString('id-ID', { day: '2-digit', month: 'short' })} ({fmtTs(row.check_in)})
              </button>
            ))}
          </div>
        </div>
      )}

      {alphaClarifications.length > 0 && (
        <div className="mb-6 bg-red-50 border border-red-200 rounded-xl p-4">
          <p className="text-sm font-semibold text-red-800 mb-3">🔴 {alphaClarifications.length} klarifikasi Alpha menunggu review — potongan besar, mohon segera diputuskan</p>
          <div className="space-y-3">
            {alphaClarifications.map(c => {
              const typeLabel = c.requested_type === 'sick' ? 'Sakit (tanpa surat)'
                : c.requested_type === 'sick_doc' ? 'Sakit (dengan surat dokter)'
                : c.requested_type === 'lupa_absen' ? 'Lupa Absen Masuk (hadir, denda Rp15.000)'
                : c.requested_type === 'leave' ? 'Libur (pakai jatah 4 hari/periode, gratis)'
                : c.requested_type === 'hadir' ? '🔍 Saya Hadir (periode transisi, GRATIS -- cek bukti di bawah!)'
                : 'Izin'
              return (
                <div key={c.id} className="bg-white border border-red-200 rounded-lg p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2 mb-1.5">
                    <div>
                      <p className="text-sm font-semibold text-slate-800">{c.employees?.full_name} — {new Date(c.date + 'T00:00:00').toLocaleDateString('id-ID', { weekday: 'short', day: '2-digit', month: 'long', year: 'numeric' })}</p>
                      <p className="text-xs text-slate-500 mt-0.5">Minta diubah jadi: <strong className="text-blue-700">{typeLabel}</strong></p>
                    </div>
                    {c.document_url && (
                      <button type="button" onClick={() => openLightbox(c.document_url!, 'Bukti/surat dokter')} className="text-xs text-blue-600 hover:underline whitespace-nowrap">📎 Lihat bukti</button>
                    )}
                  </div>
                  <p className="text-sm text-slate-600 bg-slate-50 rounded px-2.5 py-1.5 mb-2">"{c.reason}"</p>
                  {alphaRejectId === c.id ? (
                    <div className="space-y-2">
                      <textarea value={alphaRejectNote} onChange={e => setAlphaRejectNote(e.target.value)} placeholder="Alasan penolakan (opsional, untuk arsip)..." rows={2}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs outline-none" />
                      <div className="flex gap-2">
                        <button disabled={alphaReviewingId === c.id} onClick={() => reviewAlpha(c.id, false, alphaRejectNote)} className="text-xs px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium disabled:opacity-50">Konfirmasi Tolak</button>
                        <button onClick={() => { setAlphaRejectId(null); setAlphaRejectNote('') }} className="text-xs px-3 py-1.5 border border-slate-300 rounded-lg text-slate-600 hover:bg-slate-50">Batal</button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex gap-2">
                      <button disabled={alphaReviewingId === c.id} onClick={() => reviewAlpha(c.id, true)} className="text-xs px-3 py-1.5 bg-green-600 hover:bg-green-700 text-white rounded-lg font-medium disabled:opacity-50">✓ Setujui</button>
                      <button disabled={alphaReviewingId === c.id} onClick={() => setAlphaRejectId(c.id)} className="text-xs px-3 py-1.5 border border-red-300 text-red-700 rounded-lg hover:bg-red-50 font-medium disabled:opacity-50">✕ Tolak (Tetap Alpha)</button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {checkoutClarifications.length > 0 && (
        <div className="mb-6 bg-amber-50 border border-amber-200 rounded-xl p-4">
          <p className="text-sm font-semibold text-amber-800 mb-3">🟡 {checkoutClarifications.length} klarifikasi Lupa Absen Pulang menunggu review</p>
          <div className="space-y-3">
            {checkoutClarifications.map(c => (
              <div key={c.id} className="bg-white border border-amber-200 rounded-lg p-3">
                <p className="text-sm font-semibold text-slate-800 mb-1.5">{c.employees?.full_name} — {new Date(c.date + 'T00:00:00').toLocaleDateString('id-ID', { weekday: 'short', day: '2-digit', month: 'long', year: 'numeric' })}</p>
                <p className="text-sm text-slate-600 bg-slate-50 rounded px-2.5 py-1.5 mb-2">"{c.reason}"</p>
                {checkoutRejectId === c.id ? (
                  <div className="space-y-2">
                    <textarea value={checkoutRejectNote} onChange={e => setCheckoutRejectNote(e.target.value)} placeholder="Alasan penolakan (opsional, untuk arsip)..." rows={2}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs outline-none" />
                    <div className="flex gap-2">
                      <button disabled={checkoutReviewingId === c.id} onClick={() => reviewCheckout(c.id, false, checkoutRejectNote)} className="text-xs px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium disabled:opacity-50">Konfirmasi Tolak</button>
                      <button onClick={() => { setCheckoutRejectId(null); setCheckoutRejectNote('') }} className="text-xs px-3 py-1.5 border border-slate-300 rounded-lg text-slate-600 hover:bg-slate-50">Batal</button>
                    </div>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <button disabled={checkoutReviewingId === c.id} onClick={() => reviewCheckout(c.id, true)} className="text-xs px-3 py-1.5 bg-green-600 hover:bg-green-700 text-white rounded-lg font-medium disabled:opacity-50">✓ Setujui (denda Rp5.000)</button>
                    <button disabled={checkoutReviewingId === c.id} onClick={() => setCheckoutRejectId(c.id)} className="text-xs px-3 py-1.5 border border-red-300 text-red-700 rounded-lg hover:bg-red-50 font-medium disabled:opacity-50">✕ Tolak</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {overtimeClaims.length > 0 && (
        <div className="mb-6 bg-purple-50 border border-purple-200 rounded-xl p-4">
          <p className="text-sm font-semibold text-purple-800 mb-3">🕗 {overtimeClaims.length} klaim lembur menunggu review {myRole !== 'owner' && '(hanya Owner yang bisa menyetujui/menolak)'}</p>
          <div className="space-y-3">
            {overtimeClaims.map(c => (
              <div key={c.id} className="bg-white border border-purple-200 rounded-lg p-3">
                <div className="flex flex-wrap items-start justify-between gap-2 mb-1.5">
                  <p className="text-sm font-semibold text-slate-800">{c.employees?.full_name} — {new Date(c.date + 'T00:00:00').toLocaleDateString('id-ID', { weekday: 'short', day: '2-digit', month: 'long', year: 'numeric' })} — {c.overtime_hours_detected} jam</p>
                  <button type="button" onClick={() => openLightbox(c.photo_url, 'Foto kertas lembur')} className="text-xs text-blue-600 hover:underline whitespace-nowrap">📎 Lihat foto</button>
                </div>
                {myRole === 'owner' && (
                  overtimeRejectId === c.id ? (
                    <div className="space-y-2">
                      <textarea value={overtimeRejectNote} onChange={e => setOvertimeRejectNote(e.target.value)} placeholder="Alasan penolakan (opsional, untuk arsip)..." rows={2}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs outline-none" />
                      <div className="flex gap-2">
                        <button disabled={overtimeReviewingId === c.id} onClick={() => reviewOvertime(c.id, false, overtimeRejectNote)} className="text-xs px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium disabled:opacity-50">Konfirmasi Tolak</button>
                        <button onClick={() => { setOvertimeRejectId(null); setOvertimeRejectNote('') }} className="text-xs px-3 py-1.5 border border-slate-300 rounded-lg text-slate-600 hover:bg-slate-50">Batal</button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex gap-2">
                      <button disabled={overtimeReviewingId === c.id} onClick={() => reviewOvertime(c.id, true)} className="text-xs px-3 py-1.5 bg-green-600 hover:bg-green-700 text-white rounded-lg font-medium disabled:opacity-50">✓ Setujui</button>
                      <button disabled={overtimeReviewingId === c.id} onClick={() => setOvertimeRejectId(c.id)} className="text-xs px-3 py-1.5 border border-red-300 text-red-700 rounded-lg hover:bg-red-50 font-medium disabled:opacity-50">✕ Tolak</button>
                    </div>
                  )
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {lateClarifications.length > 0 && (
        <div className="mb-6 bg-orange-50 border border-orange-200 rounded-xl p-4">
          <p className="text-sm font-semibold text-orange-800 mb-3">⏱️ {lateClarifications.length} klarifikasi telat &gt;30 menit menunggu review</p>
          <div className="space-y-3">
            {lateClarifications.map(c => (
              <div key={c.id} className="bg-white border border-orange-200 rounded-lg p-3">
                <p className="text-sm font-semibold text-slate-800 mb-1.5">{c.employees?.full_name} — {new Date(c.date + 'T00:00:00').toLocaleDateString('id-ID', { weekday: 'short', day: '2-digit', month: 'long', year: 'numeric' })} — telat {c.late_minutes} menit</p>
                <p className="text-sm text-slate-600 bg-slate-50 rounded px-2.5 py-1.5 mb-2">"{c.reason}"</p>
                {lateRejectId === c.id ? (
                  <div className="space-y-2">
                    <textarea value={lateRejectNote} onChange={e => setLateRejectNote(e.target.value)} placeholder="Alasan penolakan (opsional, untuk arsip)..." rows={2}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs outline-none" />
                    <div className="flex gap-2">
                      <button disabled={lateReviewingId === c.id} onClick={() => reviewLate(c.id, false, lateRejectNote)} className="text-xs px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium disabled:opacity-50">Konfirmasi Tolak</button>
                      <button onClick={() => { setLateRejectId(null); setLateRejectNote('') }} className="text-xs px-3 py-1.5 border border-slate-300 rounded-lg text-slate-600 hover:bg-slate-50">Batal</button>
                    </div>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <button disabled={lateReviewingId === c.id} onClick={() => reviewLate(c.id, true)} className="text-xs px-3 py-1.5 bg-green-600 hover:bg-green-700 text-white rounded-lg font-medium disabled:opacity-50">✓ Setujui (hapus potongan telat)</button>
                    <button disabled={lateReviewingId === c.id} onClick={() => setLateRejectId(c.id)} className="text-xs px-3 py-1.5 border border-red-300 text-red-700 rounded-lg hover:bg-red-50 font-medium disabled:opacity-50">✕ Tolak</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {showForm && (
        <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-200 mb-6">
          <h2 className="text-lg font-semibold text-slate-800 mb-4 pb-2 border-b border-slate-100">Input Absensi Manual</h2>
          <form onSubmit={handleSubmit} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
            <div className="space-y-1">
              <label className="text-sm font-medium text-slate-700">Cabang</label>
              <select value={formBranchId} onChange={e=>setFormBranchId(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none bg-white">
                <option value="">Semua</option>
                {branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium text-slate-700">Karyawan *</label>
              <select required value={formData.employee_id} onChange={e=>setFormData({...formData,employee_id:e.target.value})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none bg-white">
                <option value="">-- Pilih --</option>
                {formEmps.map(e=><option key={e.id} value={e.id}>{e.full_name}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium text-slate-700">Tanggal *</label>
              <input type="date" required value={formData.date} onChange={e=>setFormData({...formData,date:e.target.value})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none" />
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium text-slate-700">Status *</label>
              <select required value={formData.status} onChange={e=>setFormData({...formData,status:e.target.value})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none bg-white">
                <option value="present">Hadir</option><option value="absent">Alpha</option>
                <option value="leave">Libur/Cuti</option><option value="sick">Sakit</option><option value="permission">Izin</option>
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium text-slate-700">Jam Masuk</label>
              <input type="time" value={formData.check_in} onChange={e=>setFormData({...formData,check_in:e.target.value})} disabled={formData.status!=='present'} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none disabled:bg-slate-100" />
            </div>
            <div className="space-y-1">
              <label className="text-sm font-medium text-slate-700">Jam Pulang</label>
              <input type="time" value={formData.check_out} onChange={e=>setFormData({...formData,check_out:e.target.value})} disabled={formData.status!=='present'} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none disabled:bg-slate-100" />
            </div>
            <div className="space-y-1 lg:col-span-2">
              <label className="text-sm font-medium text-slate-700">
                {formData.status === 'present' ? <>Alasan Input Manual <span className="text-red-500">*</span></> : 'Catatan'}
              </label>
              <input type="text" required={formData.status === 'present'} value={formData.notes} onChange={e=>setFormData({...formData,notes:e.target.value})}
                placeholder={formData.status === 'present' ? 'Wajib diisi — contoh: HP rusak, tidak ada sinyal GPS' : 'Opsional'}
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none" />
              {formData.status === 'present' && <p className="text-[11px] text-slate-400">Karyawan absen lewat HP secara default — isi alasan kenapa dicatat manual di sini, supaya ada jejaknya.</p>}
            </div>
            <div className="lg:col-span-4 flex justify-end">
              <button type="submit" disabled={submitting} className="px-6 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg shadow-sm transition disabled:opacity-50">{submitting?'Menyimpan...':'Simpan'}</button>
            </div>
          </form>
        </div>
      )}

      {/* Sengaja TIDAK digerbang oleh `loading` -- selama refresh (mis. sehabis Simpan di modal
          Edit), data lama tetap ditampilkan dulu sampai data baru datang. Kalau digerbang, kartu
          ini & tabel di bawah sempat kolaps jadi satu baris "Memuat...", tinggi halaman menyusut
          drastis, dan browser otomatis menggeser scroll ke atas -- terasa seperti "reset". */}
      {attendances.length > 0 && (
        <div className="mb-6 space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <div className="bg-white rounded-xl border border-green-200 shadow-sm p-3"><p className="text-xs font-medium text-green-600 uppercase mb-1">Hadir</p><p className="text-2xl font-bold text-green-700">{totalHadir} <span className="text-xs font-normal">hari</span></p></div>
            <div className="bg-red-50 rounded-xl border border-red-200 shadow-sm p-3"><p className="text-xs font-medium text-red-600 uppercase mb-1">Alpha</p><p className="text-2xl font-bold text-red-700">{totalAlpha} <span className="text-xs font-normal">hari</span></p><p className="text-xs text-red-400">dipotong</p></div>
            <div className="bg-blue-50 rounded-xl border border-blue-200 shadow-sm p-3"><p className="text-xs font-medium text-blue-600 uppercase mb-1">Sakit</p><p className="text-2xl font-bold text-blue-700">{totalSakit} <span className="text-xs font-normal">hari</span></p></div>
            <div className="bg-yellow-50 rounded-xl border border-yellow-200 shadow-sm p-3"><p className="text-xs font-medium text-yellow-600 uppercase mb-1">Izin</p><p className="text-2xl font-bold text-yellow-700">{totalIzin} <span className="text-xs font-normal">hari</span></p></div>
            <div className="bg-slate-50 rounded-xl border border-slate-200 shadow-sm p-3"><p className="text-xs font-medium text-slate-500 uppercase mb-1">Libur</p><p className="text-2xl font-bold text-slate-600">{totalLibur} <span className="text-xs font-normal">hari</span></p></div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-orange-50 rounded-xl border border-orange-200 shadow-sm p-3 flex items-center justify-between">
              <div>
                <p className="text-xs font-medium text-orange-600 uppercase mb-1">Total Keterlambatan</p>
                <p className="text-xl font-bold text-orange-700">{totalTelat} menit</p>
                {excludedTelat > 0 && <p className="text-[10px] text-orange-400 mt-0.5">Tidak termasuk {excludedTelat} menit dari karyawan yang dikecualikan aturan telat</p>}
              </div>
              <p className="text-sm text-orange-500">{Math.floor(totalTelat/60)}j {totalTelat%60}m</p>
            </div>
            <div className="bg-amber-50 rounded-xl border border-amber-200 shadow-sm p-3 flex items-center justify-between">
              <div><p className="text-xs font-medium text-amber-600 uppercase mb-1">Total Lembur</p><p className="text-xl font-bold text-amber-700">{totalLembur} jam</p></div>
              <p className="text-sm text-amber-500">{Math.round(totalLembur*60)} menit</p>
            </div>
          </div>
        </div>
      )}

      <div className="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
        <div className="p-4 border-b border-slate-200 bg-slate-50 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Periode</label>
            <input type="month" value={filterMonth} onChange={e=>setFilterMonth(e.target.value)} className="bg-white border border-slate-300 text-sm rounded-lg outline-none block w-full p-2" />
            {filterMonth && <p className="text-xs text-slate-500 mt-1">📅 {getPeriodLabel()} <span className="text-slate-400">(sama seperti periode gaji)</span></p>}
          </div>
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Karyawan</label>
            <select value={filterEmployee} onChange={e=>setFilterEmployee(e.target.value)} className="bg-white border border-slate-300 text-sm rounded-lg outline-none block w-full p-2">
              <option value="">Semua Karyawan</option>
              {employeeOptions.map(e=><option key={e.id} value={e.id}>{e.full_name}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Cabang</label>
            <select value={filterBranch} onChange={e=>setFilterBranch(e.target.value)} className="bg-white border border-slate-300 text-sm rounded-lg outline-none block w-full p-2">
              <option value="">Semua Cabang</option>
              {branches.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-500 block mb-1">Departemen</label>
            <select value={filterDept} onChange={e=>setFilterDept(e.target.value)} className="bg-white border border-slate-300 text-sm rounded-lg outline-none block w-full p-2">
              <option value="">Semua Departemen</option>
              {departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-white border-b border-slate-200">
                <th className="px-3 py-3 text-center w-10">
                  {filterEmployee ? (
                    <input type="checkbox"
                      checked={selectedRows.size > 0 && selectedRows.size === generatePeriodDates().filter(d => { const emp = employees.find(e=>e.id===filterEmployee); return !emp?.join_date || d >= emp.join_date }).length}
                      onChange={toggleSelectAll}
                      className="w-4 h-4 rounded border-slate-300 text-blue-600 cursor-pointer"
                    />
                  ) : null}
                </th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase">Tanggal</th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase">Karyawan</th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase text-center">Jadwal</th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase text-center">Masuk</th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase text-center">Pulang</th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase text-center">Telat</th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase text-center">Lembur</th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase text-center">Status</th>
                <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase text-center">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && attendances.length === 0 ? (
                <tr><td colSpan={10} className="px-4 py-8 text-center text-slate-500 text-sm">Memuat data...</td></tr>
              ) : filterEmployee ? (
                // Mode per karyawan: tampilkan SEMUA tanggal dalam periode
                generatePeriodDates().map(dateStr => {
                  const dayAtts = attendanceByDate[dateStr] || []
                  const dateObj  = new Date(dateStr + 'T00:00:00')
                  const dateLabel = dateObj.toLocaleDateString('id-ID', { weekday:'short', day:'2-digit', month:'short' })
                  const emp = employees.find(e => e.id === filterEmployee)

                  // Tanggal sebelum join_date → tampilkan "Belum Bergabung", abaikan dari semua hitungan
                  if (emp?.join_date && dateStr < emp.join_date) {
                    return (
                      <tr key={dateStr} className="bg-slate-50/20">
                        <td className="px-3 py-3 text-center"></td>
                        <td className="px-4 py-3 text-sm text-slate-300 whitespace-nowrap">{dateLabel}</td>
                        <td className="px-4 py-3"><div className="text-sm text-slate-300">{emp?.full_name}</div></td>
                        <td colSpan={6} className="px-4 py-3 text-center">
                          <span className="text-xs text-slate-300 italic">—</span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-slate-100 text-slate-400">Belum Bergabung</span>
                        </td>
                      </tr>
                    )
                  }

                  if (dayAtts.length === 0) {
                    // Tanggal tanpa data — default tampil sebagai Libur
                    const sched = emp ? getScheduleForAtt(null, emp.department_id, (emp as any).branch_id ?? null, emp) : null
                    const emptyKey = `${filterEmployee}|${dateStr}`
                    return (
                      <tr key={dateStr} className={`hover:bg-slate-50 transition ${selectedRows.has(emptyKey) ? 'bg-blue-50/50' : 'bg-slate-50/40'}`}>
                        <td className="px-3 py-3 text-center">
                          {emp && ['hr','owner','finance'].includes(myRole) && (
                            <input type="checkbox" checked={selectedRows.has(emptyKey)}
                              onChange={() => toggleRow(emptyKey, { employeeId: filterEmployee, date: dateStr })}
                              className="w-4 h-4 rounded border-slate-300 text-blue-600 cursor-pointer"
                            />
                          )}
                        </td>
                        <td className="px-4 py-3 text-sm font-semibold text-slate-500 whitespace-nowrap">{dateLabel}</td>
                        <td className="px-4 py-3">
                          <div className="text-sm font-medium text-slate-500">{emp?.full_name ?? '—'}</div>
                        </td>
                        <td className="px-4 py-3 text-center">
                          {sched ? (
                            <div>
                              <div className="text-xs font-semibold text-blue-300">{sched.name}</div>
                              <div className="text-xs text-slate-300">{fmtTime(sched.check_in_time)} – {fmtTime(sched.check_out_time)}</div>
                            </div>
                          ) : <span className="text-slate-200 text-xs">—</span>}
                        </td>
                        <td className="px-4 py-3 text-center"><span className="text-slate-300 text-xs">—</span></td>
                        <td className="px-4 py-3 text-center"><span className="text-slate-300 text-xs">—</span></td>
                        <td className="px-4 py-3 text-center"><span className="text-slate-300 text-xs">—</span></td>
                        <td className="px-4 py-3 text-center"><span className="text-slate-300 text-xs">—</span></td>
                        <td className="px-4 py-3 text-center">
                          <span className="bg-slate-100 text-slate-500 inline-flex items-center px-2 py-0.5 rounded text-xs font-medium">Libur</span>
                        </td>
                        <td className="px-4 py-3 text-center">
                          {emp && (
                            <button
                              onClick={() => {
                                setAbsenModal(true)
                                setAbsenForm({ employee_id: emp.id, date: dateStr, status: 'leave', notes: '' })
                              }}
                              className="px-2.5 py-1 text-xs font-medium bg-slate-100 border border-slate-200 text-slate-600 rounded-lg hover:bg-slate-200 transition"
                            >
                              Edit
                            </button>
                          )}
                        </td>
                      </tr>
                    )
                  }

                  // Tanggal dengan data — render tiap record normal
                  return dayAtts.map(att => {
                    const deptId = (att.employees as any)?.department_id
                    const branchId = (att.employees as any)?.branch_id ?? null
                    const sched  = getScheduleForAtt(att.check_in, deptId, branchId, att.employees)
                    const dataKey = `${filterEmployee}|${dateStr}`
                    return (
                      <tr key={att.id} className={`hover:bg-slate-50 transition ${selectedRows.has(dataKey) ? 'bg-blue-50/50' : ''}`}>
                        <td className="px-3 py-3 text-center">
                          {['hr','owner','finance'].includes(myRole) && (
                            <input type="checkbox" checked={selectedRows.has(dataKey)}
                              onChange={() => toggleRow(dataKey, { employeeId: filterEmployee, date: dateStr })}
                              className="w-4 h-4 rounded border-slate-300 text-blue-600 cursor-pointer"
                            />
                          )}
                        </td>
                        <td className="px-4 py-3 text-sm font-semibold text-slate-800 whitespace-nowrap">{dateLabel}</td>
                        <td className="px-4 py-3">
                          <div className="text-sm font-medium text-slate-800">{att.employees?.full_name}</div>
                          <div className="text-xs text-slate-500">{att.employees?.branches?.name} · {att.employees?.departments?.name}</div>
                        </td>
                        <td className="px-4 py-3 text-center">
                          {sched ? (
                            <div>
                              <div className="text-xs font-semibold text-blue-700">{sched.name}</div>
                              <div className="text-xs text-slate-400">{fmtTime(sched.check_in_time)} – {fmtTime(sched.check_out_time)}</div>
                            </div>
                          ) : <span className="text-slate-300 text-xs">—</span>}
                        </td>
                        <td className="px-4 py-3 text-sm text-center font-medium text-emerald-600">
                          {fmtTs(att.check_in)}
                          {att.check_in_photo_url && <button type="button" onClick={() => openLightbox(att.check_in_photo_url!, 'Foto absen masuk')} className="ml-1 text-slate-400 hover:text-blue-600" title="Lihat foto absen masuk">📷</button>}
                          <MapPin lat={att.check_in_lat} lng={att.check_in_lng} distance={att.check_in_distance_m} label="absen masuk" />
                          {att.check_in_gps_emergency && (
                            <button type="button" onClick={() => att.check_in_photo_url && openLightbox(att.check_in_photo_url, `Absen DARURAT masuk — ${att.check_in_distance_m ?? '?'} m dari cabang`)}
                              className="mt-1 block mx-auto px-1.5 py-0.5 rounded bg-amber-100 border border-amber-300 text-amber-800 text-[10px] font-semibold hover:bg-amber-200"
                              title={`Absen darurat: terdeteksi ${att.check_in_distance_m ?? '?'} m dari cabang (di luar radius). Klik untuk cek foto.`}>
                              🚨 Darurat · cek foto
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-3 text-sm text-center font-medium text-blue-600">
                          {fmtTs(att.check_out)}
                          {att.check_out_photo_url && <button type="button" onClick={() => openLightbox(att.check_out_photo_url!, 'Foto absen pulang')} className="ml-1 text-slate-400 hover:text-blue-600" title="Lihat foto absen pulang">📷</button>}
                          <MapPin lat={att.check_out_lat} lng={att.check_out_lng} distance={att.check_out_distance_m} label="absen pulang" />
                          {att.check_out_gps_emergency && (
                            <button type="button" onClick={() => att.check_out_photo_url && openLightbox(att.check_out_photo_url, `Absen DARURAT pulang — ${att.check_out_distance_m ?? '?'} m dari cabang`)}
                              className="mt-1 block mx-auto px-1.5 py-0.5 rounded bg-amber-100 border border-amber-300 text-amber-800 text-[10px] font-semibold hover:bg-amber-200"
                              title={`Absen darurat: terdeteksi ${att.check_out_distance_m ?? '?'} m dari cabang (di luar radius). Klik untuk cek foto.`}>
                              🚨 Darurat · cek foto
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center">
                          {att.late_minutes > 0 ? <span className="bg-red-50 text-red-700 px-2 py-0.5 rounded text-xs font-semibold">{att.late_minutes} mnt</span> : <span className="text-slate-300 text-xs">-</span>}
                        </td>
                        <td className="px-4 py-3 text-center">
                          {att.overtime_hours > 0 ? <span className="bg-amber-50 text-amber-700 px-2 py-0.5 rounded text-xs font-semibold">{att.overtime_hours} jam</span> : <span className="text-slate-300 text-xs">-</span>}
                          <OvertimePhotoIcon attendanceId={att.id} />
                        </td>
                        <td className="px-4 py-3 text-center">
                          {(() => { const s = getStatusDisplay(att); return <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${s.color}`}>{s.label}</span> })()}
                          {att.notes && att.notes !== 'Belum Masuk (Training)' && <div className="text-xs text-slate-400 mt-0.5 italic">{att.notes}</div>}
                        </td>
                        <td className="px-4 py-3 text-center">
                          {['hr','owner','finance'].includes(myRole) && (
                            <button onClick={() => openEditModal(att)} className="px-2.5 py-1 text-xs font-medium bg-blue-50 border border-blue-200 text-blue-700 rounded-lg hover:bg-blue-100 transition">Edit</button>
                          )}
                        </td>
                      </tr>
                    )
                  })
                })
              ) : attendances.length === 0 && dayOffRows.length === 0 ? (
                <tr><td colSpan={10} className="px-4 py-8 text-center text-slate-500 text-sm">Belum ada data absensi.</td></tr>
              ) : (
                // Mode semua karyawan: gabung data absensi asli + baris Libur roster (supaya
                // yang sedang libur ikut tampil jelas, tidak diam-diam hilang dari daftar),
                // diurut tanggal. Baris Libur dikecualikan kalau ternyata untuk (karyawan,
                // tanggal) yang sama sudah ada baris attendances asli (mis. HR sudah input manual).
                (() => {
                  const attKeys = new Set(attendances.map(a => `${(a as any).employee_id}|${a.date}`))
                  type MergedRow = { kind: 'att'; date: string; att: Attendance } | { kind: 'dayoff'; date: string; d: DayOffRow }
                  const merged: MergedRow[] = [
                    ...attendances.map(att => ({ kind: 'att' as const, date: att.date, att })),
                    ...dayOffRows.filter(d => !attKeys.has(`${d.employee_id}|${d.date}`)).map(d => ({ kind: 'dayoff' as const, date: d.date, d })),
                  ].sort((a, b) => a.date.localeCompare(b.date))

                  return merged.map(row => {
                    if (row.kind === 'dayoff') {
                      const d = row.d
                      return (
                        <tr key={`off-${d.employee_id}-${d.date}`} className="bg-slate-50/40">
                          <td className="px-3 py-3 text-center"></td>
                          <td className="px-4 py-3 text-sm font-semibold text-slate-500 whitespace-nowrap">{new Date(d.date+'T00:00:00').toLocaleDateString('id-ID',{weekday:'short',day:'2-digit',month:'short'})}</td>
                          <td className="px-4 py-3">
                            <div className="text-sm font-medium text-slate-500">{d.employees?.full_name}</div>
                            <div className="text-xs text-slate-400">{d.employees?.branches?.name} · {d.employees?.departments?.name}</div>
                          </td>
                          <td colSpan={5} className="px-4 py-3 text-center"><span className="text-slate-300 text-xs">—</span></td>
                          <td className="px-4 py-3 text-center">
                            <span className="bg-slate-100 text-slate-500 inline-flex items-center px-2 py-0.5 rounded text-xs font-medium">Libur</span>
                          </td>
                          <td className="px-4 py-3 text-center">
                            {['hr','owner','finance'].includes(myRole) && (
                              <button onClick={() => { setAbsenModal(true); setAbsenForm({ employee_id: d.employee_id, date: d.date, status: 'leave', notes: '' }) }}
                                className="px-2.5 py-1 text-xs font-medium bg-slate-100 border border-slate-200 text-slate-600 rounded-lg hover:bg-slate-200 transition">Edit</button>
                            )}
                          </td>
                        </tr>
                      )
                    }
                    const att = row.att
                    const deptId = (att.employees as any)?.department_id
                    const branchId = (att.employees as any)?.branch_id ?? null
                    const sched = getScheduleForAtt(att.check_in, deptId, branchId, att.employees)
                    const allKey = `${(att as any).employee_id}|${att.date}`
                    return (
                      <tr key={att.id} className={`hover:bg-slate-50 transition ${selectedRows.has(allKey) ? 'bg-blue-50/50' : ''}`}>
                        <td className="px-3 py-3 text-center">
                          {['hr','owner','finance'].includes(myRole) && (
                            <input type="checkbox" checked={selectedRows.has(allKey)}
                              onChange={() => toggleRow(allKey, { employeeId: (att as any).employee_id, date: att.date })}
                              className="w-4 h-4 rounded border-slate-300 text-blue-600 cursor-pointer"
                            />
                          )}
                        </td>
                        <td className="px-4 py-3 text-sm font-semibold text-slate-800 whitespace-nowrap">{new Date(att.date+'T00:00:00').toLocaleDateString('id-ID',{weekday:'short',day:'2-digit',month:'short'})}</td>
                        <td className="px-4 py-3">
                          <div className="text-sm font-medium text-slate-800">{att.employees?.full_name}</div>
                          <div className="text-xs text-slate-500">{att.employees?.branches?.name} · {att.employees?.departments?.name}</div>
                        </td>
                        <td className="px-4 py-3 text-center">
                          {sched ? (
                            <div>
                              <div className="text-xs font-semibold text-blue-700">{sched.name}</div>
                              <div className="text-xs text-slate-400">{fmtTime(sched.check_in_time)} – {fmtTime(sched.check_out_time)}</div>
                            </div>
                          ) : <span className="text-slate-300 text-xs">—</span>}
                        </td>
                        <td className="px-4 py-3 text-sm text-center font-medium text-emerald-600">
                          {fmtTs(att.check_in)}
                          {att.check_in_photo_url && <button type="button" onClick={() => openLightbox(att.check_in_photo_url!, 'Foto absen masuk')} className="ml-1 text-slate-400 hover:text-blue-600" title="Lihat foto absen masuk">📷</button>}
                          <MapPin lat={att.check_in_lat} lng={att.check_in_lng} distance={att.check_in_distance_m} label="absen masuk" />
                          {att.check_in_gps_emergency && (
                            <button type="button" onClick={() => att.check_in_photo_url && openLightbox(att.check_in_photo_url, `Absen DARURAT masuk — ${att.check_in_distance_m ?? '?'} m dari cabang`)}
                              className="mt-1 block mx-auto px-1.5 py-0.5 rounded bg-amber-100 border border-amber-300 text-amber-800 text-[10px] font-semibold hover:bg-amber-200"
                              title={`Absen darurat: terdeteksi ${att.check_in_distance_m ?? '?'} m dari cabang (di luar radius). Klik untuk cek foto.`}>
                              🚨 Darurat · cek foto
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-3 text-sm text-center font-medium text-blue-600">
                          {fmtTs(att.check_out)}
                          {att.check_out_photo_url && <button type="button" onClick={() => openLightbox(att.check_out_photo_url!, 'Foto absen pulang')} className="ml-1 text-slate-400 hover:text-blue-600" title="Lihat foto absen pulang">📷</button>}
                          <MapPin lat={att.check_out_lat} lng={att.check_out_lng} distance={att.check_out_distance_m} label="absen pulang" />
                          {att.check_out_gps_emergency && (
                            <button type="button" onClick={() => att.check_out_photo_url && openLightbox(att.check_out_photo_url, `Absen DARURAT pulang — ${att.check_out_distance_m ?? '?'} m dari cabang`)}
                              className="mt-1 block mx-auto px-1.5 py-0.5 rounded bg-amber-100 border border-amber-300 text-amber-800 text-[10px] font-semibold hover:bg-amber-200"
                              title={`Absen darurat: terdeteksi ${att.check_out_distance_m ?? '?'} m dari cabang (di luar radius). Klik untuk cek foto.`}>
                              🚨 Darurat · cek foto
                            </button>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center">
                          {att.late_minutes > 0 ? <span className="bg-red-50 text-red-700 px-2 py-0.5 rounded text-xs font-semibold">{att.late_minutes} mnt</span> : <span className="text-slate-300 text-xs">-</span>}
                        </td>
                        <td className="px-4 py-3 text-center">
                          {att.overtime_hours > 0 ? <span className="bg-amber-50 text-amber-700 px-2 py-0.5 rounded text-xs font-semibold">{att.overtime_hours} jam</span> : <span className="text-slate-300 text-xs">-</span>}
                          <OvertimePhotoIcon attendanceId={att.id} />
                        </td>
                        <td className="px-4 py-3 text-center">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${STATUS_COLOR[att.status]??'bg-purple-100 text-purple-800'}`}>{STATUS_LABEL[att.status]??att.status}</span>
                          {att.notes && <div className="text-xs text-slate-400 mt-0.5 italic">{att.notes}</div>}
                        </td>
                        <td className="px-4 py-3 text-center">
                          {['hr','owner','finance'].includes(myRole) && (
                            <button onClick={() => openEditModal(att)} className="px-2.5 py-1 text-xs font-medium bg-blue-50 border border-blue-200 text-blue-700 rounded-lg hover:bg-blue-100 transition">Edit</button>
                          )}
                        </td>
                      </tr>
                    )
                  })
                })()
              )}
            </tbody>
          </table>
        </div>
      </div>

      {editModal && (
        <div className="fixed inset-0 z-50 flex items-start justify-center p-4 bg-black/50 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg my-6">
            <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-200">
              <div>
                <h2 className="text-base font-bold text-slate-700">✏️ Edit Absensi</h2>
                <p className="text-xs text-slate-500 mt-0.5">{editModal.employees?.full_name} — {new Date(editModal.date+'T00:00:00').toLocaleDateString('id-ID',{day:'2-digit',month:'long',year:'numeric'})}</p>
              </div>
              <button onClick={()=>setEditModal(null)} className="text-slate-400 hover:text-slate-600 text-lg">✕</button>
            </div>
            <form onSubmit={handleEditSave} className="px-6 py-5 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Jam Masuk</label>
                  <input type="time" value={editForm.check_in} onChange={e=>{
                    const newCheckIn = e.target.value
                    setEditForm({...editForm, check_in: newCheckIn, late_minutes: computeLateMinutes(newCheckIn, editSchedule)})
                  }} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Jam Pulang</label>
                  <input type="time" value={editForm.check_out} onChange={e=>setEditForm({...editForm,check_out:e.target.value})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Status</label>
                <select value={editForm.status} onChange={e=>setEditForm({...editForm,status:e.target.value})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white">
                  <option value="present">Hadir</option>
                  <option value="permission">Izin</option>
                  <option value="sick">Sakit</option>
                  <option value="absent">Alpha</option>
                  <option value="leave">Libur</option>
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Menit Telat</label>
                  <input type="number" min="0" value={editForm.late_minutes} onChange={e=>setEditForm({...editForm,late_minutes:Math.max(0,parseInt(e.target.value)||0)})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
                  <p className="text-[10px] text-slate-400 mt-1">
                    {editSchedule ? `Otomatis dihitung dari jadwal ${editSchedule.name} (masuk ${fmtTime(editSchedule.check_in_time)}). Bisa diubah manual kalau perlu.` : 'Tidak ada jadwal terdeteksi — isi manual.'}
                  </p>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">Lembur (jam) <span className="text-slate-400 font-normal">-- maks 3 jam/hari</span></label>
                  <input type="number" min="0" max="3" step="0.5" value={editForm.overtime_hours} onChange={e=>setEditForm({...editForm,overtime_hours:Math.min(3,Math.max(0,parseFloat(e.target.value)||0))})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Alasan Perubahan <span className="text-red-500">*</span></label>
                <input type="text" required value={editForm.reason} onChange={e=>setEditForm({...editForm,reason:e.target.value})} placeholder="Contoh: Koreksi jam masuk, mesin absen error" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
              </div>
              <div className="flex gap-3 pt-1">
                <button type="button" onClick={()=>setEditModal(null)} className="flex-1 py-2 text-sm text-slate-600 border border-slate-300 rounded-lg hover:bg-slate-50">Batal</button>
                <button type="submit" disabled={editSaving} className="flex-1 py-2 text-sm text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50">{editSaving?'Menyimpan...':'Simpan Perubahan'}</button>
              </div>
            </form>

            {/* Histori Edit */}
            <div className="border-t border-slate-200 px-6 py-4">
              <p className="text-xs font-semibold text-slate-500 uppercase mb-3">Riwayat Perubahan</p>
              {loadingLogs ? (
                <p className="text-xs text-slate-400">Memuat histori...</p>
              ) : editLogs.length === 0 ? (
                <p className="text-xs text-slate-400 italic">Belum pernah diedit.</p>
              ) : (
                <div className="space-y-3 max-h-48 overflow-y-auto">
                  {editLogs.map(log => (
                    <div key={log.id} className="text-xs bg-slate-50 rounded-lg p-3 border border-slate-100">
                      <div className="flex justify-between items-start mb-1">
                        <span className="font-semibold text-slate-700">{log.editor?.full_name ?? '—'}</span>
                        <span className="text-slate-400">{new Date(log.created_at).toLocaleString('id-ID',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'})}</span>
                      </div>
                      <div className="text-slate-500 italic mb-1">"{log.reason}"</div>
                      <div className="space-y-0.5 text-slate-500">
                        {log.old_status !== log.new_status && <div>Status: <span className="line-through text-red-400">{STATUS_LABEL[log.old_status]}</span> → <span className="text-green-600">{STATUS_LABEL[log.new_status]}</span></div>}
                        {log.old_late_minutes !== log.new_late_minutes && <div>Telat: <span className="line-through text-red-400">{log.old_late_minutes} mnt</span> → <span className="text-green-600">{log.new_late_minutes} mnt</span></div>}
                        {log.old_overtime_hours !== log.new_overtime_hours && <div>Lembur: <span className="line-through text-red-400">{log.old_overtime_hours} jam</span> → <span className="text-green-600">{log.new_overtime_hours} jam</span></div>}
                        {log.old_check_in !== log.new_check_in && <div>Masuk: <span className="line-through text-red-400">{log.old_check_in ? new Date(log.old_check_in).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'}) : '—'}</span> → <span className="text-green-600">{log.new_check_in ? new Date(log.new_check_in).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'}) : '—'}</span></div>}
                        {log.old_check_out !== log.new_check_out && <div>Pulang: <span className="line-through text-red-400">{log.old_check_out ? new Date(log.old_check_out).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'}) : '—'}</span> → <span className="text-green-600">{log.new_check_out ? new Date(log.new_check_out).toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'}) : '—'}</span></div>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Floating action bar ─────────────────────────────────────────── */}
      {selectedRows.size > 0 && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 bg-slate-800 text-white rounded-2xl shadow-2xl px-5 py-3">
          <span className="text-sm font-semibold text-white">{selectedRows.size} hari dipilih</span>
          <button onClick={() => setSelectedRows(new Map())} className="text-xs text-slate-400 hover:text-white transition px-2">Batal pilih</button>
          <button
            onClick={() => { setBulkKet('leave'); setBulkJamMasuk(''); setBulkJamPulang(''); setBulkCatatan(''); setBulkModal(true) }}
            className="px-4 py-1.5 bg-blue-500 hover:bg-blue-600 rounded-lg text-sm font-semibold transition"
          >
            Terapkan Keterangan →
          </button>
        </div>
      )}

      {/* ── Bulk modal ──────────────────────────────────────────────────── */}
      {bulkModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm">
            <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-200">
              <div>
                <h2 className="text-base font-bold text-slate-700">Terapkan ke {selectedRows.size} Hari</h2>
                <p className="text-xs text-slate-500 mt-0.5">Pilih keterangan yang diterapkan ke semua hari terpilih.</p>
              </div>
              <button onClick={() => setBulkModal(false)} className="text-slate-400 hover:text-slate-600">✕</button>
            </div>
            <div className="px-6 py-5 space-y-4">
              <div className="grid grid-cols-2 gap-2">
                {[
                  { val:'present',    label:'Hadir',      active:'border-green-400 bg-green-50 text-green-700' },
                  { val:'leave',      label:'Libur',      active:'border-slate-400 bg-slate-50 text-slate-700' },
                  { val:'absent',     label:'Alpha',      active:'border-red-400 bg-red-50 text-red-700' },
                  { val:'sick',       label:'Sakit',      active:'border-blue-400 bg-blue-50 text-blue-700' },
                  { val:'permission', label:'Izin',       active:'border-yellow-400 bg-yellow-50 text-yellow-700' },
                  { val:'resign',     label:'Resign',     active:'border-rose-500 bg-rose-50 text-rose-700' },
                ].map(({ val, label, active }) => (
                  <button key={val} type="button"
                    onClick={() => setBulkKet(val)}
                    className={`py-2.5 text-sm font-medium rounded-lg border-2 transition ${bulkKet === val ? active : 'border-slate-200 text-slate-500 bg-white hover:bg-slate-50'} ${val === 'resign' ? 'col-span-2' : ''}`}
                  >
                    {label}{val === 'resign' ? ' (gaji pro-rata s/d H-1)' : ''}
                  </button>
                ))}
              </div>

              {bulkKet === 'present' && (
                <div className="space-y-3 pt-1 border-t border-slate-100">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">Jam Masuk *</label>
                      <input type="time" required value={bulkJamMasuk} onChange={e=>setBulkJamMasuk(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none" />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">Jam Pulang *</label>
                      <input type="time" required value={bulkJamPulang} onChange={e=>setBulkJamPulang(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none" />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-600 mb-1">Alasan / Dasar Konfirmasi *</label>
                    <input type="text" required value={bulkCatatan} onChange={e=>setBulkCatatan(e.target.value)}
                      placeholder="Contoh: Dikonfirmasi supervisor Budi — mesin fingerprint offline"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm outline-none" />
                  </div>
                  <p className="text-xs text-amber-600">Jam yang sama diterapkan ke semua hari terpilih. Pastikan kehadiran tiap orang/tanggal sudah diverifikasi sebelum menyimpan.</p>
                </div>
              )}

              <div className="flex gap-3 pt-1">
                <button onClick={() => setBulkModal(false)} className="flex-1 py-2 text-sm text-slate-600 border border-slate-300 rounded-lg hover:bg-slate-50">Batal</button>
                <button onClick={handleBulkSave}
                  disabled={bulkSaving || (bulkKet === 'present' && (!bulkJamMasuk || !bulkJamPulang || !bulkCatatan.trim()))}
                  className="flex-1 py-2 text-sm text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50">
                  {bulkSaving ? 'Menyimpan...' : `Simpan ${selectedRows.size} Hari`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {absenModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md">
            <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-200">
              <div>
                <h2 className="text-base font-bold text-slate-700">Tambah Keterangan Tidak Hadir</h2>
                <p className="text-xs text-slate-500 mt-0.5">Alpha & Resign dipotong gaji. Sakit/Izin/Libur tidak dipotong.</p>
              </div>
              <button onClick={()=>setAbsenModal(false)} className="text-slate-400 hover:text-slate-600">x</button>
            </div>
            <form onSubmit={handleSaveAbsen} className="px-6 py-5 space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Karyawan *</label>
                <select required value={absenForm.employee_id} onChange={e=>setAbsenForm({...absenForm,employee_id:e.target.value})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-blue-500 outline-none">
                  <option value="">-- Pilih Karyawan --</option>
                  {employees.map(e=><option key={e.id} value={e.id}>{e.full_name}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Tanggal *</label>
                <input type="date" required value={absenForm.date} onChange={e=>setAbsenForm({...absenForm,date:e.target.value})} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-2">Keterangan *</label>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { val:'leave',      label:'Libur',      active:'border-slate-400 bg-slate-50 text-slate-700',   span: false },
                    { val:'absent',     label:'Alpha',      active:'border-red-400 bg-red-50 text-red-700',         span: false },
                    { val:'sick',       label:'Sakit',      active:'border-blue-400 bg-blue-50 text-blue-700',      span: false },
                    { val:'permission', label:'Izin',       active:'border-yellow-400 bg-yellow-50 text-yellow-700', span: false },
                    { val:'resign',     label:'Resign (gaji pro-rata s/d H-1)', active:'border-rose-500 bg-rose-50 text-rose-700', span: true },
                  ].map(({val,label,active,span})=>(
                    <button key={val} type="button"
                      onClick={()=>setAbsenForm({...absenForm, status:val})}
                      className={`py-2.5 text-sm font-medium rounded-lg border-2 transition ${span ? 'col-span-2' : ''} ${absenForm.status===val ? active : 'border-slate-200 text-slate-500 bg-white hover:bg-slate-50'}`}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Catatan (opsional)</label>
                <input type="text" value={absenForm.notes} onChange={e=>setAbsenForm({...absenForm,notes:e.target.value})} placeholder="Contoh: Sakit demam" className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none" />
              </div>
              <div className="flex gap-3 pt-1">
                <button type="button" onClick={()=>setAbsenModal(false)} className="flex-1 py-2 text-sm text-slate-600 border border-slate-300 rounded-lg hover:bg-slate-50">Batal</button>
                <button type="submit" disabled={absenSaving||!absenForm.employee_id||!absenForm.date} className="flex-1 py-2 text-sm text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50">{absenSaving?'Menyimpan...':'Simpan'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  )
}
