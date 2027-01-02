import {
  openDB, requestPersistentStorage, putRecord, getAll, getSetting, setSetting
} from './db.js';
import { uuid, queueOperation, runSync } from './sync.js';

const IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

let syncStatus = navigator.onLine ? 'Setup Required' : 'Offline';
let activeTab = 'dashboard';
let monitorMode = 'makeup'; // 'makeup' | 'membership'
let bookingFilter = 'ALL'; // ALL | Green | Red | Yellow | Completed | NotInterested
let bookingViewMode = 'full'; // 'full' | 'single' | 'hub'
let membershipFilter = 'ALL'; // ALL | Green | Red | Yellow | NotInterested | Completed
let membershipListOpen = false;
let calMonthDate = new Date();
calMonthDate.setDate(1);
let selectedCalDate = localTodayIso();
let followupFilterDate = localTodayIso();
let bookingLookupQuery = '';
let idleTimerId = null;
let isScreenLocked = false;
let isSyncRunning = false;
let syncPendingAgain = false;
let isMutating = false;
let isHandlingPopstate = false;
let backGuardSeeded = false;

function seedBackGuard() {
  if (backGuardSeeded) return;
  backGuardSeeded = true;
  try {
    history.replaceState({ vtGuard: true, tab: activeTab }, '', location.href);
    history.pushState({ vtGuard: true, tab: activeTab }, '', location.href);
  } catch (_) {}
}

function pushAppHistoryState(tab) {
  if (isHandlingPopstate) return;
  try {
    history.pushState({ vtGuard: true, tab }, '', location.href);
  } catch (_) {}
}

function isAnyModalOpen() {
  const bModal = document.getElementById('bookingModal');
  const nModal = document.getElementById('newBookingModal');
  return Boolean((bModal && !bModal.classList.contains('hidden')) || (nModal && !nModal.classList.contains('hidden')));
}

function closeOpenModals() {
  let closed = false;
  ['bookingModal', 'newBookingModal'].forEach(id => {
    const el = document.getElementById(id);
    if (el && !el.classList.contains('hidden')) {
      el.classList.add('hidden');
      closed = true;
    }
  });
  return closed;
}

function localTodayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDateShort(val) {
  if (!val) return 'No date';
  const m = String(val).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(val);
  const year2 = m[1].slice(-2);
  const monthName = MONTHS_SHORT[Number(m[2]) - 1] || m[2];
  const day = String(Number(m[3])).padStart(2, '0');
  return `${day} ${monthName} ${year2}`;
}

function showBanner(msg) {
  const w = document.getElementById('storageWarn');
  if (!w) return;
  w.classList.remove('hidden');
  w.textContent = msg;
}

function updatePill(status) {
  syncStatus = status;
  const pill = document.getElementById('syncPill');
  if (pill) pill.textContent = status;
}

function triggerBackgroundSync() {
  if (isSyncRunning) {
    syncPendingAgain = true;
    return;
  }
  isSyncRunning = true;
  (async () => {
    try {
      await runSync(updatePill);
    } catch (_) {
    } finally {
      isSyncRunning = false;
      if (syncPendingAgain) {
        syncPendingAgain = false;
        triggerBackgroundSync();
      }
    }
  })();
}

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function waLink(phone) {
  const digits = normalizePhone(phone);
  const intl = digits.length === 10 ? '91' + digits : digits;
  return `https://wa.me/${intl}`;
}

async function isOwner() {
  try {
    return Boolean(await getSetting('owner_token', ''));
  } catch (_) {
    return false;
  }
}

async function triggerIdleSessionTimeout() {
  isScreenLocked = true;
  try {
    await setSetting('owner_token', '');
  } catch (_) {}
  updatePill('Session Timed Out');
  const lockModal = document.getElementById('lockScreenModal');
  if (lockModal) lockModal.classList.remove('hidden');
}

function resetIdleTimer() {
  if (isScreenLocked) return;
  if (idleTimerId) clearTimeout(idleTimerId);
  idleTimerId = setTimeout(triggerIdleSessionTimeout, IDLE_TIMEOUT_MS);
}

function initIdleWatcher() {
  ['pointerdown', 'keydown', 'touchstart', 'scroll', 'mousemove'].forEach(ev => {
    window.addEventListener(ev, resetIdleTimer, { passive: true });
  });
  const unlockBtn = document.getElementById('unlockScreenBtn');
  if (unlockBtn) {
    unlockBtn.onclick = () => {
      isScreenLocked = false;
      const lockModal = document.getElementById('lockScreenModal');
      if (lockModal) lockModal.classList.add('hidden');
      resetIdleTimer();
      switchTab('sync');
    };
  }
  resetIdleTimer();
}

function sortByDateAsc(list) {
  return [...list].sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || '')) ||
    String(a.start_time || '').localeCompare(String(b.start_time || ''))
  );
}

function isMembershipRecord(b) { return b && String(b.service || '').trim().toLowerCase() === 'membership'; }
function normProb(b) { return String(b && b.probability || '').trim().toLowerCase(); }
function normStage(b) { return String(b && b.stage || '').trim().toLowerCase(); }
function isActiveMembershipCandidate(b) {
  const st = normStage(b);
  return st !== 'completed' && st !== 'not interested' && st !== 'cancelled';
}
function isMembershipConfirmed(b) {
  if (!isActiveMembershipCandidate(b)) return false;
  const p = normProb(b);
  const st = normStage(b);
  return st === 'booked' || st === 'confirmed' || p === 'green' || p === 'confirmed';
}
function isMembershipLikely(b) {
  if (!isActiveMembershipCandidate(b) || isMembershipConfirmed(b)) return false;
  const p = normProb(b);
  return p === 'red' || p === 'likely' || p === 'likely to book' || p === 'likely to confirm';
}
function isMembershipLessLikely(b) {
  if (!isActiveMembershipCandidate(b) || isMembershipConfirmed(b) || isMembershipLikely(b)) return false;
  const p = normProb(b);
  return p === 'yellow' || p === 'less likely' || p === 'less possible' || p === 'less likely to book';
}
function isMakeupRecord(b) { return !b || b.service !== 'Membership'; }
function isCompletedBooking(b) { return b.stage === 'Completed'; }
function isNotInterestedBooking(b) { return b.stage === 'Not Interested'; }
function isConfirmedBooking(b) {
  const st = String(b.stage || '').trim().toLowerCase();
  const pr = String(b.probability || '').trim().toLowerCase();
  if (st === 'completed' || st === 'not interested' || st === 'cancelled') return false;
  if (pr === 'red' || pr === 'yellow') return false;
  return st === 'booked' || st === 'confirmed' || pr === 'green' || pr === 'confirmed';
}
function isLikelyBooking(b) {
  const st = String(b.stage || '').trim().toLowerCase();
  const pr = String(b.probability || '').trim().toLowerCase();
  if (st === 'booked' || st === 'confirmed' || st === 'completed' || st === 'not interested' || st === 'cancelled') return false;
  return pr === 'red' || pr === 'likely' || pr === 'likely to confirm';
}
function isLessPossibleBooking(b) {
  const st = String(b.stage || '').trim().toLowerCase();
  const pr = String(b.probability || '').trim().toLowerCase();
  if (st === 'booked' || st === 'confirmed' || st === 'completed' || st === 'not interested' || st === 'cancelled') return false;
  return pr === 'yellow' || pr === 'less possible' || pr === 'less likely';
}

function bookingCardClass(b) {
  if (isCompletedBooking(b)) return 'booking-card-Completed';
  if (isNotInterestedBooking(b)) return 'booking-card-NotInterested';
  return `booking-card-${b.probability || 'Green'}`;
}

function calDotClass(b) {
  if (isCompletedBooking(b)) return 'prob-Completed';
  if (isNotInterestedBooking(b)) return 'prob-NotInterested';
  return `prob-${b.probability || 'Green'}`;
}

function formatTimeOpt(t) { return t ? t : 'Not set'; }
function formatDurOpt(d) { return d ? `${d}m` : 'Optional'; }

async function autoCompletePastConfirmed() {
  const bookings = await getAll('bookings');
  const today = localTodayIso();
  const now = new Date().toISOString();
  let changed = false;
  for (const b of bookings) {
    if (!b.is_deleted && b.service !== 'Membership' && isConfirmedBooking(b) && b.date && String(b.date) < today) {
      const baseRev = Number(b.revision) || 1;
      const discussions = Array.isArray(b.discussions) ? [...b.discussions] : [];
      discussions.push({
        id: uuid(),
        date: today,
        time: new Date().toTimeString().slice(0, 5),
        note: 'Automatically shifted to Completed after booking date'
      });
      const updated = {
        ...b,
        stage: 'Completed',
        discussions,
        revision: baseRev + 1,
        updated_at: now,
        source: 'PWA'
      };
      await putRecord('bookings', updated);
      await queueOperation('bookings', b.record_id, baseRev, updated);
      changed = true;
    }
  }
  if (changed) {
    updatePill('Pending Sync');
    runSync(updatePill);
  }
}

async function updateBookingShift(recordId, nextStage, nextProb, label) {
  if (isMutating) return;
  const ok = window.confirm(`Are you sure you want to change status to "${label || nextStage}"?`);
  if (!ok) return;
  isMutating = true;
  try {
    const bookings = await getAll('bookings');
    const existing = bookings.find(b => b.record_id === recordId);
    if (!existing) return;
    const now = new Date().toISOString();
    const baseRev = Number(existing.revision) || 1;
    const discussions = Array.isArray(existing.discussions) ? [...existing.discussions] : [];
    discussions.push({
      id: uuid(),
      date: localTodayIso(),
      time: new Date().toTimeString().slice(0, 5),
      note: `Shifted status to ${nextStage}${nextProb ? ' (' + nextProb + ')' : ''}`
    });
    const updated = {
      ...existing,
      stage: nextStage,
      probability: nextProb || existing.probability,
      discussions,
      revision: baseRev + 1,
      updated_at: now,
      source: 'PWA'
    };
    await putRecord('bookings', updated);
    await queueOperation('bookings', recordId, baseRev, updated);
    updatePill('Pending Sync');
    renderActive();
    triggerBackgroundSync();
  } finally {
    isMutating = false;
  }
}

async function deleteBooking(recordId) {
  if (isMutating) return;
  const ok = window.confirm('Are you sure you want to delete this customer/booking everywhere?');
  if (!ok) return;
  isMutating = true;
  try {
  const [bookings, followups, customers] = await Promise.all([
    getAll('bookings'),
    getAll('followups'),
    getAll('customers')
  ]);
  const existing = bookings.find(b => b.record_id === recordId);
  if (!existing) return;
  const now = new Date().toISOString();
  const baseRev = Number(existing.revision) || 1;
  const updated = { ...existing, is_deleted: true, revision: baseRev + 1, updated_at: now, source: 'PWA' };
  await putRecord('bookings', updated);
  await queueOperation('bookings', recordId, baseRev, updated);

  const bPhoneNorm = normalizePhone(existing.phone);
  const hasOtherActiveSamePhone = bPhoneNorm && bookings.some(b =>
    b.record_id !== recordId &&
    !b.is_deleted &&
    String(b.stage || '').trim().toLowerCase() !== 'cancelled' &&
    normalizePhone(b.phone) === bPhoneNorm
  );

  // Cascade soft-delete linked followups (and same-phone followups if no other active booking uses that phone)
  for (const f of followups) {
    if (f.is_deleted) continue;
    const matchByBooking = f.linked_booking_id === recordId;
    const matchByPhone = !hasOtherActiveSamePhone && bPhoneNorm && normalizePhone(f.phone) === bPhoneNorm;
    if (matchByBooking || matchByPhone) {
      const fRev = Number(f.revision) || 1;
      const fUpdated = { ...f, is_deleted: true, revision: fRev + 1, updated_at: now };
      await putRecord('followups', fUpdated);
      await queueOperation('followups', f.record_id, fRev, fUpdated);
    }
  }

  // Cascade soft-delete customer record if no other active booking shares this phone
  if (!hasOtherActiveSamePhone && bPhoneNorm) {
    for (const c of customers) {
      if (c.is_deleted) continue;
      if (normalizePhone(c.phone) === bPhoneNorm) {
        const cRev = Number(c.revision) || 1;
        const cUpdated = { ...c, is_deleted: true, revision: cRev + 1, updated_at: now };
        await putRecord('customers', cUpdated);
        await queueOperation('customers', c.record_id, cRev, cUpdated);
      }
    }
  }

  updatePill('Pending Sync');
  renderActive();
  triggerBackgroundSync();
  } finally {
    isMutating = false;
  }
}

function renderShiftButtons(b, owner) {
  if (!owner) return '';
  const btns = [];
  if (isLessPossibleBooking(b)) {
    btns.push(`<button class="btn btn-sm prob-Red" data-shift="${b.record_id}|New Enquiry|Red|Likely to Confirm">→ Likely</button>`);
    btns.push(`<button class="btn btn-sm prob-Green" data-shift="${b.record_id}|Booked|Green|Confirmed">→ Confirm</button>`);
    btns.push(`<button class="btn btn-sm btn-grey" data-shift="${b.record_id}|Not Interested||Not Interested">→ Not Interested</button>`);
  } else if (isLikelyBooking(b)) {
    btns.push(`<button class="btn btn-sm prob-Green" data-shift="${b.record_id}|Booked|Green|Confirmed">→ Confirm</button>`);
    btns.push(`<button class="btn btn-sm btn-grey" data-shift="${b.record_id}|Not Interested||Not Interested">→ Not Interested</button>`);
  } else if (isConfirmedBooking(b)) {
    btns.push(`<button class="btn btn-sm" style="background:var(--purple)" data-shift="${b.record_id}|Completed|Green|Completed">→ Completed</button>`);
  } else if (b.service === 'Membership' && !isCompletedBooking(b)) {
    btns.push(`<button class="btn btn-sm" style="background:var(--purple)" data-shift="${b.record_id}|Completed|Green|Completed">→ Completed</button>`);
  }
  btns.push(`<button class="btn btn-sm btn-danger" data-del="${b.record_id}">Delete</button>`);
  return btns.join('');
}

async function openNewBookingModal() {
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  if (!owner) {
    alert('Unlock Owner Mode in Sync & Settings to create bookings.');
    return;
  }
  let uploadedCustomerPhoto = '';
  const modal = document.getElementById('newBookingModal');
  const body = document.getElementById('newBookingModalBody');
  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <h3 style="margin:0">New Booking</h3>
      <button class="btn btn-sm btn-outline" id="closeNewBookingBtn">Close</button>
    </div>
    <form id="newBookingForm">
      <input name="customer_name" placeholder="Customer name *" required />
      <input name="phone" placeholder="Phone number *" required />
      <label style="font-size:12px;color:var(--muted)">Customer Photo (Optional)</label>
      <input id="newBookingPhotoInput" type="file" accept="image/*" />
      <img id="newBookingPhotoPreview" class="cust-photo-preview hidden" alt="Customer preview" />
      <label style="font-size:12px;color:var(--muted)">Service *</label>
      <select name="service" id="newBookingServiceSelect" required>
        <option value="Bridal booking">Bridal booking</option>
        <option value="Party makeup">Party makeup</option>
        <option value="Others">Others</option>
      </select>
      <div id="newBookingDateWrap">
        <label style="font-size:12px;color:var(--muted)">Date *</label>
        <input name="date" id="newBookingDateInput" type="date" value="${localTodayIso()}" required />
      </div>
      <label style="font-size:12px;color:var(--muted)">Follow-up Date *</label>
      <input name="followup_date" id="newBookingFollowupInput" type="date" value="${localTodayIso()}" required />
      <div class="grid-2">
        <div>
          <label style="font-size:12px;color:var(--muted)">Time (Optional)</label>
          <input name="start_time" type="time" />
        </div>
        <div>
          <label style="font-size:12px;color:var(--muted)">Duration in mins (Optional)</label>
          <input name="duration_min" type="number" placeholder="Optional" />
        </div>
      </div>
      <input name="staff" placeholder="Staff member (Optional)" />
      <div class="grid-2">
        <div>
          <label style="font-size:12px;color:var(--muted)">Stage</label>
          <select name="stage">
            <option>Booked</option>
            <option>New Enquiry</option>
            <option>Completed</option>
            <option>Not Interested</option>
          </select>
        </div>
        <div>
          <label style="font-size:12px;color:var(--muted)">Booking Type / Colour</label>
          <select name="probability">
            <option value="Green">Green — Confirmed</option>
            <option value="Red">Red — Likely to confirm</option>
            <option value="Yellow">Yellow — Less possible</option>
          </select>
        </div>
      </div>
      <textarea name="notes" placeholder="Notes (Optional)"></textarea>
      <button class="btn btn-gold" type="submit" style="width:100%;padding:11px">Save Booking</button>
    </form>
  `;
  modal.classList.remove('hidden');
  pushAppHistoryState(activeTab);
  document.getElementById('closeNewBookingBtn').onclick = () => modal.classList.add('hidden');
  modal.onclick = e => { if (e.target === modal) modal.classList.add('hidden'); };

  const photoInput = document.getElementById('newBookingPhotoInput');
  const photoPreview = document.getElementById('newBookingPhotoPreview');
  photoInput.onchange = e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      uploadedCustomerPhoto = reader.result;
      photoPreview.src = uploadedCustomerPhoto;
      photoPreview.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
  };

  const serviceSelect = document.getElementById('newBookingServiceSelect');
  const dateWrap = document.getElementById('newBookingDateWrap');
  const dateInput = document.getElementById('newBookingDateInput');
  const syncServiceDateField = () => {
    const isMembership = serviceSelect.value === 'Membership';
    if (isMembership) {
      dateWrap.classList.add('hidden');
      dateInput.required = false;
      dateInput.value = '';
    } else {
      dateWrap.classList.remove('hidden');
      dateInput.required = true;
      if (!dateInput.value) dateInput.value = localTodayIso();
    }
  };
  serviceSelect.onchange = syncServiceDateField;
  syncServiceDateField();

  document.getElementById('newBookingForm').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const serviceVal = fd.get('service');
    const isMembership = serviceVal === 'Membership';
    const followupDate = String(fd.get('followup_date') || '').trim();
    if (!followupDate) {
      alert('Follow-up date is mandatory for all bookings.');
      return;
    }
    const phoneNorm = normalizePhone(fd.get('phone'));
    const bookingDate = isMembership ? '' : (fd.get('date') || '');
    const isDuplicate = bookings.some(x => {
      if (x.is_deleted || String(x.stage || '').trim().toLowerCase() === 'cancelled') return false;
      const xPhone = normalizePhone(x.phone);
      if (!phoneNorm || xPhone !== phoneNorm) return false;
      if (isMembership) return isMembershipRecord(x);
      return !isMembershipRecord(x) && String(x.date || '') === String(bookingDate);
    });
    if (isDuplicate) {
      alert(isMembership
        ? 'A Membership record with this mobile number already exists.'
        : 'A Makeup booking with this mobile number and booking date already exists.');
      return;
    }
    const id = uuid();
    const code = 'VT-BK-' + String(bookings.length + 1).padStart(5, '0');
    const now = new Date().toISOString();
    const durVal = fd.get('duration_min');
    const record = {
      record_id: id,
      booking_code: code,
      revision: 1,
      customer_name: fd.get('customer_name'),
      phone: fd.get('phone'),
      customer_photo: uploadedCustomerPhoto || '',
      service: serviceVal,
      date: bookingDate,
      followup_date: followupDate,
      start_time: fd.get('start_time') || '',
      duration_min: durVal ? Number(durVal) : '',
      staff: fd.get('staff') || '',
      stage: fd.get('stage'),
      probability: fd.get('probability'),
      notes: fd.get('notes') || '',
      discussions: [],
      photos: [],
      created_at: now,
      updated_at: now,
      source: 'PWA',
      is_deleted: false
    };
    await putRecord('bookings', record);
    await queueOperation('bookings', id, 0, record);

    const fuId = uuid();
    const fuRecord = {
      record_id: fuId,
      revision: 1,
      customer_name: record.customer_name,
      phone: record.phone,
      scheduled_date: followupDate,
      scheduled_time: record.start_time || '11:00',
      staff: record.staff || '',
      status: 'Pending',
      linked_booking_id: id,
      notes: record.notes || `${serviceVal} follow-up`,
      created_at: now,
      updated_at: now,
      is_deleted: false
    };
    await putRecord('followups', fuRecord);
    await queueOperation('followups', fuId, 0, fuRecord);

    modal.classList.add('hidden');
    updatePill('Pending Sync');
    renderActive();
    triggerBackgroundSync();
  };
}

function resolveBookingRecord(bookings, recordId, phone) {
  const idStr = String(recordId || '').trim();
  const phoneNorm = normalizePhone(phone);
  if (idStr) {
    const exact = bookings.find(b => String(b.record_id || '').trim() === idStr);
    if (exact) return exact;
  }
  if (phoneNorm) {
    const activeByPhone = bookings.find(b =>
      !b.is_deleted &&
      String(b.stage || '').trim().toLowerCase() !== 'cancelled' &&
      normalizePhone(b.phone) === phoneNorm
    );
    if (activeByPhone) return activeByPhone;
    const anyByPhone = bookings.find(b => !b.is_deleted && normalizePhone(b.phone) === phoneNorm);
    if (anyByPhone) return anyByPhone;
  }
  return null;
}

function openCustomerContactPopup(contact) {
  const modal = document.getElementById('bookingModal');
  const body = document.getElementById('bookingModalBody');
  if (!modal || !body || !contact) return;
  const phone = contact.phone || '';
  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">
      <h3 style="margin:0">${contact.name || 'Customer'}</h3>
      <button class="btn btn-sm btn-outline" id="closeContactModalBtn">Close</button>
    </div>
    <div class="card" style="margin-bottom:10px">
      <p style="font-size:15px;margin:0;line-height:1.6">
        <strong>Phone:</strong> ${phone || '-'}<br>
        <strong>Details:</strong> ${contact.meta || 'Synced customer'}
      </p>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      ${phone ? `<a class="btn btn-sm btn-outline" href="tel:${phone}">Call</a>` : ''}
      ${phone ? `<a class="btn btn-sm btn-gold" target="_blank" href="${waLink(phone)}">WhatsApp</a>` : ''}
    </div>
  `;
  modal.classList.remove('hidden');
  pushAppHistoryState(activeTab);
  document.getElementById('closeContactModalBtn').onclick = () => modal.classList.add('hidden');
  modal.onclick = e => { if (e.target === modal) modal.classList.add('hidden'); };
}

async function openBookingPopup(recordId) {
  const [bookings, followups, owner] = await Promise.all([getAll('bookings'), getAll('followups'), isOwner()]);
  const b = resolveBookingRecord(bookings, recordId, '');
  if (!b) return;

  const today = localTodayIso();
  const discussions = Array.isArray(b.discussions) ? [...b.discussions] : [];
  followups
    .filter(f => !f.is_deleted && f.linked_booking_id === b.record_id && String(f.scheduled_date || '') <= today && f.notes)
    .forEach(f => {
      const exists = discussions.some(d => d.date === f.scheduled_date && d.note === f.notes);
      if (!exists) {
        discussions.push({ id: f.record_id, date: f.scheduled_date, time: f.scheduled_time || '', note: f.notes });
      }
    });
  discussions.sort((x, y) => String(x.date || '').localeCompare(String(y.date || '')));

  const photos = Array.isArray(b.photos) ? b.photos : [];
  const modal = document.getElementById('bookingModal');
  const body = document.getElementById('bookingModalBody');
  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">
      <h3 style="margin:0">${b.booking_code || 'Booking'} — ${b.customer_name}</h3>
      <button class="btn btn-sm btn-outline" id="closeModalBtn">Close</button>
    </div>
    ${b.customer_photo ? `<img src="${b.customer_photo}" class="cust-photo-detail" alt="${b.customer_name}" />` : ''}
    ${owner ? `
      <div style="margin-bottom:8px">
        <label style="font-size:12px;color:var(--muted)">${b.customer_photo ? 'Change Customer Photo' : 'Add Customer Photo'}</label>
        <input type="file" id="editCustomerPhotoInput" accept="image/*" />
      </div>
    ` : ''}
    <div class="card ${bookingCardClass(b)}" style="margin-bottom:10px">
      <p style="font-size:13px;margin:0;line-height:1.5">
        <strong>Phone:</strong> ${b.phone || '-'}<br>
        <strong>Service:</strong> ${b.service || '-'}<br>
        <strong>Booking Date:</strong> ${formatDateShort(b.date)}<br>
        <strong>Follow-up Date:</strong> ${b.followup_date ? formatDateShort(b.followup_date) : '-'}<br>
        <strong>Time:</strong> ${formatTimeOpt(b.start_time)} • <strong>Duration:</strong> ${formatDurOpt(b.duration_min)}<br>
        <strong>Staff:</strong> ${b.staff || 'Unassigned'}<br>
        <strong>Stage:</strong> ${b.stage || 'Booked'}<br>
        <strong>Notes:</strong> ${b.notes || '-'}
      </p>
    </div>
    ${owner ? `
      <div style="margin-bottom:10px">
        <button class="btn btn-sm btn-outline" id="toggleEditDetailsBtn">Edit Details</button>
        <form id="editDetailsForm" class="hidden" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border)">
          <input name="customer_name" value="${(b.customer_name || '').replace(/"/g, '&quot;')}" placeholder="Customer name *" required />
          <input name="phone" value="${(b.phone || '').replace(/"/g, '&quot;')}" placeholder="Phone number *" required />
          <label style="font-size:12px;color:var(--muted)">Service</label>
          <select name="service">
            <option value="Bridal booking" ${b.service === 'Bridal booking' ? 'selected' : ''}>Bridal booking</option>
            <option value="Party makeup" ${b.service === 'Party makeup' ? 'selected' : ''}>Party makeup</option>
            <option value="Membership" ${b.service === 'Membership' ? 'selected' : ''}>Membership</option>
            <option value="Others" ${b.service === 'Others' ? 'selected' : ''}>Others</option>
          </select>
          <div class="grid-2">
            <div>
              <label style="font-size:12px;color:var(--muted)">Visit / Booking Date</label>
              <input name="date" type="date" value="${b.date || ''}" />
            </div>
            <div>
              <label style="font-size:12px;color:var(--muted)">Follow-up Date</label>
              <input name="followup_date" type="date" value="${b.followup_date || ''}" />
            </div>
          </div>
          <div class="grid-2">
            <div>
              <label style="font-size:12px;color:var(--muted)">Time</label>
              <input name="start_time" type="time" value="${b.start_time || ''}" />
            </div>
            <div>
              <label style="font-size:12px;color:var(--muted)">Duration (mins)</label>
              <input name="duration_min" type="number" value="${b.duration_min || ''}" />
            </div>
          </div>
          <input name="staff" value="${(b.staff || '').replace(/"/g, '&quot;')}" placeholder="Staff member" />
          <div class="grid-2">
            <div>
              <label style="font-size:12px;color:var(--muted)">Stage</label>
              <select name="stage">
                <option value="Booked" ${b.stage === 'Booked' ? 'selected' : ''}>Booked</option>
                <option value="New Enquiry" ${b.stage === 'New Enquiry' ? 'selected' : ''}>New Enquiry</option>
                <option value="Completed" ${b.stage === 'Completed' ? 'selected' : ''}>Completed</option>
                <option value="Not Interested" ${b.stage === 'Not Interested' ? 'selected' : ''}>Not Interested</option>
              </select>
            </div>
            <div>
              <label style="font-size:12px;color:var(--muted)">Booking Type / Colour</label>
              <select name="probability">
                <option value="Green" ${b.probability === 'Green' ? 'selected' : ''}>Green — Confirmed</option>
                <option value="Red" ${b.probability === 'Red' ? 'selected' : ''}>Red — Likely to confirm</option>
                <option value="Yellow" ${b.probability === 'Yellow' ? 'selected' : ''}>Yellow — Less possible</option>
              </select>
            </div>
          </div>
          <textarea name="notes" placeholder="Notes">${b.notes || ''}</textarea>
          <button class="btn btn-gold btn-sm" type="submit" style="width:100%">Save Updated Details</button>
        </form>
      </div>
    ` : ''}
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
      <a class="btn btn-sm btn-outline" href="tel:${b.phone}">Call</a>
      <a class="btn btn-sm btn-gold" target="_blank" href="${waLink(b.phone, `Hello ${b.customer_name}, regarding your ${b.service}${b.date ? ' appointment at THE VELVET TRESS on ' + formatDateShort(b.date) : ' with THE VELVET TRESS'}.`)}">WhatsApp</a>
      ${renderShiftButtons(b, owner)}
    </div>
    ${isCompletedBooking(b) ? `
      <div class="card" style="margin-top:8px">
        <strong>Completed Booking Photos (${photos.length})</strong>
        ${owner ? `<input type="file" id="completedPhotoInput" accept="image/*" style="margin-top:6px" />` : ''}
        <div class="photo-grid">
          ${photos.map(src => `<img src="${src}" alt="Completed work" />`).join('') || '<div style="font-size:12px;color:var(--muted)">No photos added yet.</div>'}
        </div>
      </div>
    ` : ''}
    ${owner ? `
      <form id="modalFollowForm" style="border-top:1px solid var(--border);padding-top:10px;margin-top:8px">
        <strong>Set Next Follow-up Date & Discussion</strong>
        <label style="font-size:12px;color:var(--muted);display:block;margin-top:6px">Planned Salon Visit Date</label>
        <input type="date" name="visit_date" value="${b.date || ''}" />
        <label style="font-size:12px;color:var(--muted);display:block;margin-top:6px">Next Follow-up Date</label>
        <input type="date" name="followup_date" value="${b.followup_date || ''}" ${['booked', 'completed', 'not interested'].includes(String(b.stage || '').trim().toLowerCase()) ? '' : 'required'} />
        <textarea name="discussion" placeholder="What was discussed with the customer?" required></textarea>
        <button class="btn btn-gold btn-sm" type="submit">Save Follow-up & Discussion</button>
      </form>
    ` : ''}
    <div style="margin-top:12px">
      <strong>Conversation History Till Today (${formatDateShort(today)})</strong>
      <div style="margin-top:6px">
        ${discussions.map(d => `
          <div class="disc-item">
            <strong>${formatDateShort(d.date)} ${d.time || ''}</strong>
            <div>${d.note || ''}</div>
          </div>
        `).join('') || '<div style="font-size:12px;color:var(--muted)">No conversations recorded yet.</div>'}
      </div>
    </div>
  `;
  modal.classList.remove('hidden');
  pushAppHistoryState(activeTab);
  document.getElementById('closeModalBtn').onclick = () => modal.classList.add('hidden');
  const toggleEditBtn = document.getElementById('toggleEditDetailsBtn');
  const editDetailsForm = document.getElementById('editDetailsForm');
  if (toggleEditBtn && editDetailsForm) {
    toggleEditBtn.onclick = () => editDetailsForm.classList.toggle('hidden');
    editDetailsForm.onsubmit = async e => {
      e.preventDefault();
      if (isMutating) return;
      isMutating = true;
      try {
        const fd = new FormData(editDetailsForm);
        const now = new Date().toISOString();
        const baseRev = Number(b.revision) || 1;
        const durVal = fd.get('duration_min');
        const updatedBooking = {
          ...b,
          customer_name: String(fd.get('customer_name') || '').trim(),
          phone: String(fd.get('phone') || '').trim(),
          service: String(fd.get('service') || b.service),
          date: String(fd.get('date') || ''),
          followup_date: String(fd.get('followup_date') || ''),
          start_time: String(fd.get('start_time') || ''),
          duration_min: durVal ? Number(durVal) : '',
          staff: String(fd.get('staff') || ''),
          stage: String(fd.get('stage') || b.stage),
          probability: String(fd.get('probability') || b.probability),
          notes: String(fd.get('notes') || ''),
          revision: baseRev + 1,
          updated_at: now,
          source: 'PWA'
        };
        await putRecord('bookings', updatedBooking);
        await queueOperation('bookings', b.record_id, baseRev, updatedBooking);
        updatePill('Pending Sync');
        modal.classList.add('hidden');
        renderActive();
        triggerBackgroundSync();
      } finally {
        isMutating = false;
      }
    };
  }
  modal.onclick = e => { if (e.target === modal) modal.classList.add('hidden'); };

  const editCustPhoto = document.getElementById('editCustomerPhotoInput');
  if (editCustPhoto) {
    editCustPhoto.onchange = e => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const now = new Date().toISOString();
        const baseRev = Number(b.revision) || 1;
        const updatedBooking = { ...b, customer_photo: reader.result, revision: baseRev + 1, updated_at: now, source: 'PWA' };
        await putRecord('bookings', updatedBooking);
        openBookingPopup(b.record_id);
        renderActive();
      };
      reader.readAsDataURL(file);
    };
  }

  body.querySelectorAll('[data-shift]').forEach(btn => {
    btn.onclick = () => {
      const [id, st, pr, lbl] = btn.dataset.shift.split('|');
      modal.classList.add('hidden');
      updateBookingShift(id, st, pr, lbl);
    };
  });
  body.querySelectorAll('[data-del]').forEach(btn => {
    btn.onclick = () => {
      modal.classList.add('hidden');
      deleteBooking(btn.dataset.del);
    };
  });

  const photoInput = document.getElementById('completedPhotoInput');
  if (photoInput) {
    photoInput.onchange = e => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const now = new Date().toISOString();
        const baseRev = Number(b.revision) || 1;
        const nextPhotos = [...photos, reader.result];
        const updatedBooking = { ...b, photos: nextPhotos, revision: baseRev + 1, updated_at: now, source: 'PWA' };
        await putRecord('bookings', updatedBooking);
        openBookingPopup(b.record_id);
        renderActive();
      };
      reader.readAsDataURL(file);
    };
  }

  const fuForm = document.getElementById('modalFollowForm');
  if (fuForm) {
    let fuSubmitting = false;
    const fuSubmitBtn = fuForm.querySelector('button[type="submit"]');
    const fuDateInput = fuForm.querySelector('input[name="followup_date"]');
    const discInput = fuForm.querySelector('textarea[name="discussion"]');
    const stageLower = String(b.stage || '').trim().toLowerCase();
    const exemptFromFuDate = ['booked', 'completed', 'not interested'].includes(stageLower);
    const syncDiscRequired = () => {
      if (!discInput || !fuDateInput) return;
      const clearingExempt = exemptFromFuDate && !String(fuDateInput.value || '').trim();
      discInput.required = !clearingExempt;
    };
    if (fuDateInput) fuDateInput.addEventListener('input', syncDiscRequired);
    syncDiscRequired();

    fuForm.onsubmit = async e => {
      e.preventDefault();
      if (fuSubmitting) return;
      fuSubmitting = true;
      if (fuSubmitBtn) fuSubmitBtn.disabled = true;
      try {
        const fd = new FormData(fuForm);
        const fuDate = String(fd.get('followup_date') || '').trim();
        if (!fuDate && !exemptFromFuDate) {
          alert('Follow-up date is mandatory unless the booking is Booked, Completed, or Not Interested.');
          return;
        }
        const rawNote = String(fd.get('discussion') || '').trim();
        if (!rawNote && !(exemptFromFuDate && !fuDate)) {
          alert('Please enter a discussion note.');
          return;
        }
        const note = rawNote || 'Follow-up date cleared';
        const now = new Date().toISOString();
        const baseRev = Number(b.revision) || 1;
        const nextDisc = rawNote
          ? [...discussions, { id: uuid(), date: today, time: new Date().toTimeString().slice(0, 5), note: rawNote }]
          : discussions;
        const visitDateVal = String(fd.get('visit_date') || '').trim();
        const nextFuDate = fuDate ? fuDate : (exemptFromFuDate ? '' : (b.followup_date || ''));
        const updatedBooking = { ...b, date: visitDateVal, followup_date: nextFuDate, discussions: nextDisc, revision: baseRev + 1, updated_at: now, source: 'PWA' };
        await putRecord('bookings', updatedBooking);
        await queueOperation('bookings', b.record_id, baseRev, updatedBooking);

        const bPhoneNorm = normalizePhone(b.phone);
        if (!fuDate && exemptFromFuDate) {
          const stalePending = followups.filter(f =>
            !f.is_deleted &&
            !['Completed', 'Confirmed', 'Rejected', 'Rescheduled'].includes(f.status || '') &&
            (f.linked_booking_id === b.record_id || (bPhoneNorm && normalizePhone(f.phone) === bPhoneNorm))
          );
          for (const oldFu of stalePending) {
            const oldRev = Number(oldFu.revision) || 1;
            const oldUpdated = { ...oldFu, status: 'Rescheduled', updated_at: now, revision: oldRev + 1 };
            await putRecord('followups', oldUpdated);
            await queueOperation('followups', oldFu.record_id, oldRev, oldUpdated);
          }
        }

        if (fuDate) {
          if (fuDate === today) {
            const keepToday = window.confirm('The selected follow-up date is today. Do you still want it to appear in Today\'s Follow-ups?');
            if (!keepToday) return;
          }
          const existingPending = followups.filter(f =>
            !f.is_deleted &&
            !['Completed', 'Confirmed', 'Rejected', 'Rescheduled'].includes(f.status || '') &&
            (f.linked_booking_id === b.record_id || (bPhoneNorm && normalizePhone(f.phone) === bPhoneNorm))
          );
          for (const oldFu of existingPending) {
            const oldRev = Number(oldFu.revision) || 1;
            const oldUpdated = { ...oldFu, status: 'Rescheduled', updated_at: now, revision: oldRev + 1 };
            await putRecord('followups', oldUpdated);
            await queueOperation('followups', oldFu.record_id, oldRev, oldUpdated);
          }

          const fuId = uuid();
          const fuRecord = {
            record_id: fuId,
            revision: 1,
            customer_name: b.customer_name,
            phone: b.phone,
            scheduled_date: fuDate,
            scheduled_time: '11:00',
            staff: b.staff || '',
            status: 'Pending',
            linked_booking_id: b.record_id,
            notes: note,
            created_at: now,
            updated_at: now,
            is_deleted: false
          };
          await putRecord('followups', fuRecord);
          await queueOperation('followups', fuId, 0, fuRecord);
        }

        updatePill('Pending Sync');
        modal.classList.add('hidden');
        renderActive();
        triggerBackgroundSync();
      } finally {
        fuSubmitting = false;
        if (fuSubmitBtn) fuSubmitBtn.disabled = false;
      }
    };
  }
}


async function openNewMembershipModal() {
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  if (!owner) {
    alert('Unlock Owner Mode in Sync & Settings to create memberships.');
    return;
  }
  const modal = document.getElementById('newBookingModal');
  const body = document.getElementById('newBookingModalBody');
  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <h3 style="margin:0">New Membership Customer</h3>
      <button class="btn btn-sm btn-outline" id="closeNewMembershipBtn">Close</button>
    </div>
    <form id="newMembershipForm">
      <input name="customer_name" placeholder="Customer name *" required />
      <input name="phone" placeholder="Phone number *" required />
      <label style="font-size:12px;color:var(--muted)">Follow-up Date *</label>
      <input name="followup_date" type="date" value="${localTodayIso()}" required />
      <input name="staff" placeholder="Staff member (Optional)" />
      <div class="grid-2">
        <div>
          <label style="font-size:12px;color:var(--muted)">Stage</label>
          <select name="stage">
            <option value="New Enquiry">New Enquiry</option>
            <option value="Booked">Booked</option>
            <option value="Not Interested">Not Interested</option>
            <option value="Completed">Completed</option>
          </select>
        </div>
        <div>
          <label style="font-size:12px;color:var(--muted)">Likelihood</label>
          <select name="probability">
            <option value="Green">Confirmed</option>
            <option value="Red">Likely to book</option>
            <option value="Yellow">Less likely to book</option>
          </select>
        </div>
      </div>
      <textarea name="notes" placeholder="Membership notes (Optional)"></textarea>
      <button class="btn btn-gold" type="submit" style="width:100%;padding:11px">Save Membership</button>
    </form>
  `;
  modal.classList.remove('hidden');
  document.getElementById('closeNewMembershipBtn').onclick = () => modal.classList.add('hidden');
  modal.onclick = e => { if (e.target === modal) modal.classList.add('hidden'); };

  document.getElementById('newMembershipForm').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const followupDate = String(fd.get('followup_date') || '').trim();
    if (!followupDate) {
      alert('Follow-up date is mandatory for membership customers.');
      return;
    }
    const phoneNorm = normalizePhone(fd.get('phone'));
    const isDuplicateMem = bookings.some(x =>
      !x.is_deleted &&
      String(x.stage || '').trim().toLowerCase() !== 'cancelled' &&
      isMembershipRecord(x) &&
      phoneNorm &&
      normalizePhone(x.phone) === phoneNorm
    );
    if (isDuplicateMem) {
      alert('A Membership record with this mobile number already exists.');
      return;
    }
    const id = uuid();
    const code = 'VT-MB-' + String(bookings.length + 1).padStart(5, '0');
    const now = new Date().toISOString();
    const record = {
      record_id: id,
      booking_code: code,
      revision: 1,
      customer_name: fd.get('customer_name'),
      phone: fd.get('phone'),
      customer_photo: '',
      service: 'Membership',
      date: '',
      followup_date: followupDate,
      start_time: '',
      duration_min: '',
      staff: fd.get('staff') || '',
      stage: fd.get('stage'),
      probability: fd.get('probability'),
      notes: fd.get('notes') || '',
      discussions: [],
      photos: [],
      created_at: now,
      updated_at: now,
      source: 'PWA',
      is_deleted: false
    };
    await putRecord('bookings', record);
    await queueOperation('bookings', id, 0, record);

    const fuId = uuid();
    const fuRecord = {
      record_id: fuId,
      revision: 1,
      customer_name: record.customer_name,
      phone: record.phone,
      scheduled_date: followupDate,
      scheduled_time: '11:00',
      staff: record.staff || '',
      status: 'Pending',
      linked_booking_id: id,
      notes: record.notes || 'Membership follow-up',
      created_at: now,
      updated_at: now,
      is_deleted: false
    };
    await putRecord('followups', fuRecord);
    await queueOperation('followups', fuId, 0, fuRecord);

    modal.classList.add('hidden');
    updatePill('Pending Sync');
    renderActive();
    triggerBackgroundSync();
  };
}

async function renderMembershipList(containerId) {
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  const allMem = bookings.filter(b => !b.is_deleted && b.stage !== 'Cancelled' && isMembershipRecord(b));

  let filtered = allMem;
  let heading = 'All Memberships / Not Interested';
  if (membershipFilter === 'Green') { filtered = allMem.filter(isMembershipConfirmed); heading = 'Membership — Confirmed'; }
  else if (membershipFilter === 'Red') { filtered = allMem.filter(isMembershipLikely); heading = 'Membership — Likely to Book'; }
  else if (membershipFilter === 'Yellow') { filtered = allMem.filter(isMembershipLessLikely); heading = 'Membership — Less Likely to Book'; }
  else if (membershipFilter === 'NotInterested') { filtered = allMem.filter(isNotInterestedBooking); heading = 'Membership — Not Interested'; }
  else if (membershipFilter === 'Completed') { filtered = allMem.filter(isCompletedBooking); heading = 'Membership — Completed'; }

  const filterBar = `
    <div class="card">
      <div class="filter-bar">
        <button class="filter-btn ${membershipFilter === 'ALL' ? 'active' : ''}" data-mf="ALL">All / Not Interested</button>
        <button class="filter-btn ${membershipFilter === 'Green' ? 'active' : ''}" data-mf="Green">Confirmed</button>
        <button class="filter-btn ${membershipFilter === 'Red' ? 'active' : ''}" data-mf="Red">Likely</button>
        <button class="filter-btn ${membershipFilter === 'Yellow' ? 'active' : ''}" data-mf="Yellow">Less Likely</button>
        <button class="filter-btn ${membershipFilter === 'NotInterested' ? 'active' : ''}" data-mf="NotInterested">Not Interested</button>
        <button class="filter-btn ${membershipFilter === 'Completed' ? 'active' : ''}" data-mf="Completed">Completed</button>
      </div>
    </div>
  `;

  const topBar = `
    <div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <h3 style="margin:0">${heading} (${filtered.length})</h3>
      <div style="display:flex;gap:6px;align-items:center">
        ${owner ? `<button class="btn btn-gold btn-sm" id="openNewMembershipBtn">+ New Membership</button>` : ''}
        <button class="btn btn-outline btn-sm" id="collapseMembershipListBtn">Back to Ring</button>
      </div>
    </div>
  `;

  const rowsHtml = filtered.map(b => `
    <div class="card booking-card-Membership" style="cursor:pointer" data-open="${b.record_id}">
      <strong>${b.customer_name} — Membership</strong>
      <div style="font-size:13px;margin:4px 0">${b.booking_code || ''} • Follow-up: ${formatDateShort(b.followup_date)} • ${b.staff || 'Unassigned'}</div>
      <div style="font-size:12px;opacity:0.85">Stage: ${b.stage || 'New Enquiry'} • No booking date</div>
      <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap" onclick="event.stopPropagation()">
        <a class="btn btn-sm btn-outline" href="tel:${b.phone}">Call</a>
        <a class="btn btn-sm btn-gold" target="_blank" href="${waLink(b.phone, `Hello ${b.customer_name}, following up on your Membership with THE VELVET TRESS.`)}">WhatsApp</a>
        ${renderShiftButtons(b, owner)}
      </div>
    </div>`).join('') || '<div class="card">No membership records in this category.</div>';

  const target = document.getElementById(containerId);
  target.innerHTML = filterBar + topBar + rowsHtml;

  target.querySelectorAll('[data-mf]').forEach(btn => {
    btn.onclick = () => { membershipFilter = btn.dataset.mf; renderMembershipList(containerId); };
  });
  const hideMemBtn = document.getElementById('collapseMembershipListBtn');
  if (hideMemBtn) {
    hideMemBtn.onclick = () => {
      membershipListOpen = false;
      renderDashboard();
    };
  }
  const newMemBtn = document.getElementById('openNewMembershipBtn');
  if (newMemBtn) newMemBtn.onclick = openNewMembershipModal;
  target.querySelectorAll('[data-open]').forEach(card => {
    card.onclick = () => openBookingPopup(card.dataset.open);
  });
  target.querySelectorAll('[data-shift]').forEach(btn => {
    btn.onclick = () => {
      const [id, st, pr, lbl] = btn.dataset.shift.split('|');
      updateBookingShift(id, st, pr, lbl);
    };
  });
  target.querySelectorAll('[data-del]').forEach(btn => {
    btn.onclick = () => deleteBooking(btn.dataset.del);
  });
}

async function renderDashboard() {
  await autoCompletePastConfirmed();
  const [bookings, followups] = await Promise.all([getAll('bookings'), getAll('followups')]);
  const allActive = bookings.filter(b => !b.is_deleted && String(b.stage || '').trim().toLowerCase() !== 'cancelled');
  const makeupActive = allActive.filter(isMakeupRecord);
  const membershipActive = allActive.filter(isMembershipRecord);
  const today = localTodayIso();

  const confirmedCount = makeupActive.filter(isConfirmedBooking).length;
  const likelyCount = makeupActive.filter(isLikelyBooking).length;
  const lessCount = makeupActive.filter(isLessPossibleBooking).length;
  const dueFollowCount = getDueFollowupsForDate(followups, bookings, today, today).length;

  const memConfirmed = membershipActive.filter(isMembershipConfirmed).length;
  const memLikely = membershipActive.filter(isMembershipLikely).length;
  const memLess = membershipActive.filter(isMembershipLessLikely).length;

  const switcherHtml = `
    <div style="display:flex;gap:8px;margin-bottom:12px">
      <button class="btn ${monitorMode === 'makeup' ? 'btn-gold' : 'btn-outline'}" style="flex:1" id="modeMakeupBtn">Makeup Monitoring</button>
      <button class="btn ${monitorMode === 'membership' ? 'btn-gold' : 'btn-outline'}" style="flex:1" id="modeMembershipBtn">Membership Monitoring</button>
    </div>
  `;

  if (monitorMode === 'membership') {
    const ringCardHtml = membershipListOpen ? '' : `
      <div class="card dashboard-card" style="display:flex;justify-content:center;align-items:center;padding:56px 8px 64px">
        <div style="position:relative;width:254px;height:254px;border-radius:50%;border:2px dashed rgba(212,175,55,0.55)">
          <button id="mCenterBtn" title="All Membership / Not Interested" style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:96px;height:96px;border-radius:50%;border:3px solid var(--gold);background:linear-gradient(145deg,#3c0d1b,#6e1a33);color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:pointer;z-index:3">
            <span style="font-size:22px;font-weight:800">${membershipActive.length}</span>
            <span style="font-size:10px;font-weight:700;text-transform:uppercase">Membership</span>
          </button>
          <div style="position:absolute;inset:0;border-radius:50%;animation:vtOrbitCW 34s linear infinite">
            <button id="mConfirmBtn" style="position:absolute;top:-39px;left:50%;transform:translateX(-50%);width:78px;height:78px;border-radius:50%;border:2px solid #fff;background:#1b7f4b;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:pointer">
              <span style="font-size:18px;font-weight:800">${memConfirmed}</span>
              <span style="font-size:10px;font-weight:700">Confirmed</span>
            </button>
            <button id="mLikelyBtn" style="position:absolute;bottom:6px;left:-14px;width:78px;height:78px;border-radius:50%;border:2px solid #fff;background:#c62828;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:pointer">
              <span style="font-size:18px;font-weight:800">${memLikely}</span>
              <span style="font-size:10px;font-weight:700">Likely</span>
            </button>
            <button id="mLessBtn" style="position:absolute;bottom:6px;right:-14px;width:78px;height:78px;border-radius:50%;border:2px solid #fff;background:#b26a00;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:pointer">
              <span style="font-size:18px;font-weight:800">${memLess}</span>
              <span style="font-size:10px;font-weight:700">Less Likely</span>
            </button>
          </div>
        </div>
      </div>
    `;

    document.getElementById('view-dashboard').innerHTML = `
      ${switcherHtml}
      ${ringCardHtml}
      <style>
        @keyframes vtSpinCCW { from { transform: translate(-50%,-50%) rotate(0deg); } to { transform: translate(-50%,-50%) rotate(-360deg); } }
        @keyframes vtOrbitCW { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        .booking-card-Membership { border-left: 5px solid #4a148c; background: #f6f0ff; }
      </style>
      <div id="membershipDashList"></div>
    `;

    document.getElementById('modeMakeupBtn').onclick = () => { monitorMode = 'makeup'; membershipListOpen = false; renderDashboard(); };
    document.getElementById('modeMembershipBtn').onclick = () => { monitorMode = 'membership'; membershipListOpen = false; renderDashboard(); };

    const focusMembershipCategory = async (filterKey) => {
      membershipFilter = filterKey;
      membershipListOpen = true;
      renderDashboard();
    };

    if (!membershipListOpen) {
      document.getElementById('mCenterBtn').onclick = () => focusMembershipCategory('ALL');
      document.getElementById('mConfirmBtn').onclick = () => focusMembershipCategory('Green');
      document.getElementById('mLikelyBtn').onclick = () => focusMembershipCategory('Red');
      document.getElementById('mLessBtn').onclick = () => focusMembershipCategory('Yellow');
    } else {
      await renderMembershipList('membershipDashList');
      const listEl = document.getElementById('membershipDashList');
      if (listEl) listEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return;
  }

  document.getElementById('view-dashboard').innerHTML = `
    ${switcherHtml}
    <div class="card dashboard-card">
      <div class="circle-ring">
        <button class="circle-center-logo" id="cLogoCompleted" title="View All / Completed / Not Interested">
          <img src="vt-logo.png" alt="THE VELVET TRESS" onerror="this.alt='VT'" />
        </button>
        <button class="circle-btn c-green pos-0" id="cConfirm">
          <span class="count">${confirmedCount}</span>
          <span class="label">Confirm Booking</span>
        </button>
        <button class="circle-btn c-red pos-1" id="cLikely">
          <span class="count">${likelyCount}</span>
          <span class="label">Likely to Confirm</span>
        </button>
        <button class="circle-btn c-yellow pos-2" id="cLess">
          <span class="count">${lessCount}</span>
          <span class="label">Less Possible</span>
        </button>
        <button class="circle-btn c-calendar pos-3" id="cCalendar">
          <span class="count">${makeupActive.length}</span>
          <span class="label">Calendar</span>
        </button>
        <button class="circle-btn c-followup pos-4" id="cFollowup">
          <span class="count">${dueFollowCount}</span>
          <span class="label">Today's Follow-up</span>
        </button>
      </div>
    </div>
  `;

  document.getElementById('modeMakeupBtn').onclick = () => { monitorMode = 'makeup'; renderDashboard(); };
  document.getElementById('modeMembershipBtn').onclick = () => { monitorMode = 'membership'; renderDashboard(); };

  document.getElementById('cLogoCompleted').onclick = () => {
    bookingFilter = 'ALL';
    bookingViewMode = 'hub';
    switchTab('bookings', false);
  };
  document.getElementById('cConfirm').onclick = () => {
    bookingFilter = 'Green';
    bookingViewMode = 'single';
    switchTab('bookings', false);
  };
  document.getElementById('cLikely').onclick = () => {
    bookingFilter = 'Red';
    bookingViewMode = 'single';
    switchTab('bookings', false);
  };
  document.getElementById('cLess').onclick = () => {
    bookingFilter = 'Yellow';
    bookingViewMode = 'single';
    switchTab('bookings', false);
  };
  document.getElementById('cCalendar').onclick = () => switchTab('calendar');
  document.getElementById('cFollowup').onclick = () => switchTab('followups');
}

function renderBookingCardsOnly(list, owner) {
  return list.map(b => `
    <div class="card ${bookingCardClass(b)}" style="cursor:pointer" data-open="${b.record_id}">
      <strong>${formatDateShort(b.date)} ${b.start_time ? '• ' + b.start_time : ''} — ${b.customer_name}</strong>
      <div style="font-size:13px;margin:4px 0">${b.booking_code || ''} • ${b.service} • ${b.staff || 'Unassigned'}</div>
      <div style="font-size:12px;opacity:0.85">Stage: ${b.stage || 'Booked'}</div>
      <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap" onclick="event.stopPropagation()">
        <a class="btn btn-sm btn-outline" href="tel:${b.phone}">Call</a>
        <a class="btn btn-sm btn-gold" target="_blank" href="${waLink(b.phone)}">WhatsApp</a>
        ${renderShiftButtons(b, owner)}
      </div>
    </div>`).join('') || '<div class="card">No bookings in this category.</div>';
}

function wireBookingCardHandlers(container) {
  if (!container) return;
  container.querySelectorAll('[data-open]').forEach(card => {
    card.onclick = () => openBookingPopup(card.dataset.open);
  });
  container.querySelectorAll('[data-shift]').forEach(btn => {
    btn.onclick = () => {
      const [id, st, pr, lbl] = btn.dataset.shift.split('|');
      updateBookingShift(id, st, pr, lbl);
    };
  });
  container.querySelectorAll('[data-del]').forEach(btn => {
    btn.onclick = () => deleteBooking(btn.dataset.del);
  });
}

async function renderBookings() {
  await autoCompletePastConfirmed();
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  const active = bookings.filter(b => !b.is_deleted && !['Cancelled', 'Not Interested'].includes(String(b.stage || '').trim()));

  let filtered = active;
  let heading = 'All Bookings';
  if (bookingFilter === 'Green') { filtered = active.filter(isConfirmedBooking); heading = 'Confirmed Bookings'; }
  else if (bookingFilter === 'Red') { filtered = active.filter(isLikelyBooking); heading = 'Likely to Confirm'; }
  else if (bookingFilter === 'Yellow') { filtered = active.filter(isLessPossibleBooking); heading = 'Less Possible Bookings'; }
  else if (bookingFilter === 'Completed') { filtered = active.filter(isCompletedBooking); heading = 'Completed Bookings'; }
  else if (bookingFilter === 'NotInterested') { filtered = active.filter(isNotInterestedBooking); heading = 'Not Interested'; }

  const filterListByQuery = (baseList, query) => {
    const qRaw = String(query || '').trim().toLowerCase();
    const qDigits = normalizePhone(qRaw);
    if (!qRaw) return sortByDateAsc(baseList);
    return sortByDateAsc(baseList.filter(b => {
      const nameMatch = String(b.customer_name || '').toLowerCase().includes(qRaw);
      const codeMatch = String(b.booking_code || '').toLowerCase().includes(qRaw);
      const phoneNorm = normalizePhone(b.phone);
      const phoneMatch = (qDigits && phoneNorm.includes(qDigits)) || String(b.phone || '').toLowerCase().includes(qRaw);
      return nameMatch || codeMatch || phoneMatch;
    }));
  };

  const list = filterListByQuery(filtered, bookingLookupQuery);

  let filterBar = '';
  if (bookingViewMode === 'hub') {
    filterBar = `
      <div class="card">
        <div class="filter-bar">
          <button class="filter-btn ${bookingFilter === 'ALL' ? 'active' : ''}" data-f="ALL">All</button>
          <button class="filter-btn ${bookingFilter === 'Completed' ? 'active' : ''}" data-f="Completed">Completed</button>
          <button class="filter-btn ${bookingFilter === 'NotInterested' ? 'active' : ''}" data-f="NotInterested">Not Interested</button>
        </div>
      </div>
    `;
  } else if (bookingViewMode === 'full') {
    filterBar = `
      <div class="card">
        <div class="filter-bar">
          <button class="filter-btn ${bookingFilter === 'ALL' ? 'active' : ''}" data-f="ALL">All</button>
          <button class="filter-btn ${bookingFilter === 'Green' ? 'active' : ''}" data-f="Green">Confirmed</button>
          <button class="filter-btn ${bookingFilter === 'Red' ? 'active' : ''}" data-f="Red">Likely</button>
          <button class="filter-btn ${bookingFilter === 'Yellow' ? 'active' : ''}" data-f="Yellow">Less Possible</button>
          <button class="filter-btn ${bookingFilter === 'Completed' ? 'active' : ''}" data-f="Completed">Completed</button>
          <button class="filter-btn ${bookingFilter === 'NotInterested' ? 'active' : ''}" data-f="NotInterested">Not Interested</button>
        </div>
      </div>
    `;
  }

  const topBar = `
    <div class="card" style="display:flex;flex-direction:column;gap:8px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <h3 style="margin:0" id="bookingsHeadingText">${heading} (${list.length})</h3>
        ${owner ? `<button class="btn btn-gold btn-sm" id="openNewBookingBtn">+ New Booking</button>` : ''}
      </div>
      <div style="display:flex;gap:6px;align-items:center">
        <input id="bookingLookupInput" type="search" value="${bookingLookupQuery.replace(/"/g, '&quot;')}" placeholder="Lookup by name, mobile no., or VT no. (VT-BK-...)" style="margin:0;flex:1" />
        <button class="btn btn-outline btn-sm ${bookingLookupQuery ? '' : 'hidden'}" id="clearBookingLookupBtn">Clear</button>
      </div>
    </div>
  `;

  const viewBookingsEl = document.getElementById('view-bookings');
  viewBookingsEl.innerHTML = `${filterBar}${topBar}<div id="bookingsListContainer">${renderBookingCardsOnly(list, owner)}</div>`;

  const listContainer = document.getElementById('bookingsListContainer');
  const headingEl = document.getElementById('bookingsHeadingText');
  const lookupInput = document.getElementById('bookingLookupInput');
  const clearLookupBtn = document.getElementById('clearBookingLookupBtn');

  document.querySelectorAll('#view-bookings [data-f]').forEach(btn => {
    btn.onclick = () => { bookingFilter = btn.dataset.f; renderBookings(); };
  });

  if (lookupInput) {
    lookupInput.oninput = () => {
      bookingLookupQuery = lookupInput.value;
      const updatedList = filterListByQuery(filtered, bookingLookupQuery);
      if (headingEl) headingEl.textContent = `${heading} (${updatedList.length})`;
      if (clearLookupBtn) clearLookupBtn.classList.toggle('hidden', !bookingLookupQuery);
      if (listContainer) {
        listContainer.innerHTML = renderBookingCardsOnly(updatedList, owner);
        wireBookingCardHandlers(listContainer);
      }
    };
  }
  if (clearLookupBtn) {
    clearLookupBtn.onclick = () => {
      bookingLookupQuery = '';
      if (lookupInput) {
        lookupInput.value = '';
        lookupInput.focus();
      }
      const updatedList = filterListByQuery(filtered, '');
      if (headingEl) headingEl.textContent = `${heading} (${updatedList.length})`;
      clearLookupBtn.classList.add('hidden');
      if (listContainer) {
        listContainer.innerHTML = renderBookingCardsOnly(updatedList, owner);
        wireBookingCardHandlers(listContainer);
      }
    };
  }

  const newBtn = document.getElementById('openNewBookingBtn');
  if (newBtn) newBtn.onclick = openNewBookingModal;

  wireBookingCardHandlers(listContainer);
}

async function renderCalendar() {
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  const active = bookings.filter(b => !b.is_deleted && b.stage !== 'Cancelled');

  const year = calMonthDate.getFullYear();
  const month = calMonthDate.getMonth();
  const monthPrefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  const firstDow = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const monthLabel = `${MONTHS_SHORT[month]} ${String(year).slice(-2)}`;

  const monthBookings = active.filter(b => String(b.date || '').startsWith(monthPrefix));

  let cells = '';
  ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].forEach(d => { cells += `<div class="cal-dow">${d}</div>`; });
  for (let i = 0; i < firstDow; i++) cells += `<div class="cal-day" style="opacity:0.35"></div>`;

  for (let day = 1; day <= daysInMonth; day++) {
    const iso = `${monthPrefix}-${String(day).padStart(2, '0')}`;
    const dayBookings = monthBookings.filter(b => b.date === iso);
    const dots = dayBookings.slice(0, 3).map(b =>
      `<div class="cal-dot ${calDotClass(b)}">${b.start_time ? b.start_time + ' ' : ''}${b.customer_name}</div>`
    ).join('');
    const more = dayBookings.length > 3 ? `<div style="font-size:9px;color:var(--muted)">+${dayBookings.length - 3} more</div>` : '';
    cells += `
      <div class="cal-day ${iso === selectedCalDate ? 'selected' : ''}" data-date="${iso}">
        <div class="day-num">${day}</div>
        ${dots}${more}
      </div>`;
  }

  const dayList = sortByDateAsc(monthBookings.filter(b => b.date === selectedCalDate));
  const dayCards = dayList.map(b => `
    <div class="card ${bookingCardClass(b)}" style="cursor:pointer" data-open="${b.record_id}">
      <strong>${b.start_time ? b.start_time + ' — ' : ''}${b.customer_name}</strong>
      <div style="font-size:13px">${b.service} • ${b.staff || 'Unassigned'} • Stage: ${b.stage || 'Booked'}</div>
      <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap" onclick="event.stopPropagation()">
        ${renderShiftButtons(b, owner)}
      </div>
    </div>`).join('') || '<div class="card">No bookings on this date.</div>';

  document.getElementById('view-calendar').innerHTML = `
    <div class="card cal-swipe-area" id="calSwipeBox">
      <div class="cal-header">
        <button class="btn btn-sm btn-outline" id="prevMonthBtn">Prev</button>
        <strong>${monthLabel} (${monthBookings.length} bookings)</strong>
        <button class="btn btn-sm btn-outline" id="nextMonthBtn">Next</button>
      </div>
      <div class="cal-hint">Swipe/scroll left for next month • Swipe/scroll right for previous month</div>
      <div class="cal-grid">${cells}</div>
    </div>
    <div class="card"><h3 style="margin:0">Bookings on ${formatDateShort(selectedCalDate)} (${dayList.length})</h3></div>
    ${dayCards}`;

  document.getElementById('prevMonthBtn').onclick = () => { calMonthDate.setMonth(calMonthDate.getMonth() - 1); renderCalendar(); };
  document.getElementById('nextMonthBtn').onclick = () => { calMonthDate.setMonth(calMonthDate.getMonth() + 1); renderCalendar(); };

  const swipeBox = document.getElementById('calSwipeBox');
  let touchStartX = null;
  swipeBox.addEventListener('touchstart', e => { touchStartX = e.changedTouches[0].clientX; }, { passive: true });
  swipeBox.addEventListener('touchend', e => {
    if (touchStartX === null) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    touchStartX = null;
    if (dx < -45) { calMonthDate.setMonth(calMonthDate.getMonth() + 1); renderCalendar(); }
    else if (dx > 45) { calMonthDate.setMonth(calMonthDate.getMonth() - 1); renderCalendar(); }
  }, { passive: true });

  let wheelLock = false;
  swipeBox.addEventListener('wheel', e => {
    if (Math.abs(e.deltaX) > 30 && !wheelLock) {
      wheelLock = true;
      if (e.deltaX < 0) calMonthDate.setMonth(calMonthDate.getMonth() + 1);
      else calMonthDate.setMonth(calMonthDate.getMonth() - 1);
      renderCalendar();
      setTimeout(() => { wheelLock = false; }, 350);
    }
  }, { passive: true });

  document.querySelectorAll('#view-calendar .cal-day[data-date]').forEach(el => {
    el.onclick = () => { selectedCalDate = el.dataset.date; renderCalendar(); };
  });
  document.querySelectorAll('#view-calendar [data-open]').forEach(el => {
    el.onclick = () => openBookingPopup(el.dataset.open);
  });
  document.querySelectorAll('#view-calendar [data-shift]').forEach(btn => {
    btn.onclick = () => {
      const [id, st, pr, lbl] = btn.dataset.shift.split('|');
      updateBookingShift(id, st, pr, lbl);
    };
  });
  document.querySelectorAll('#view-calendar [data-del]').forEach(btn => {
    btn.onclick = () => deleteBooking(btn.dataset.del);
  });
}

function getDueFollowupsForDate(followups, bookings, targetDate, today) {
  const activeDue = followups.filter(f => {
    if (f.is_deleted) return false;
    if (['Completed', 'Confirmed', 'Rejected', 'Rescheduled'].includes(f.status || '')) return false;
    const fDate = String(f.scheduled_date || '');
    if (targetDate === today) {
      if (fDate && fDate > today) return false;
    } else {
      if (fDate !== targetDate) return false;
    }
    const lb = f.linked_booking_id
      ? bookings.find(b => b.record_id === f.linked_booking_id)
      : bookings.find(b => !b.is_deleted && normalizePhone(b.phone) && normalizePhone(b.phone) === normalizePhone(f.phone));
    if (lb) {
      const lbStage = String(lb.stage || '').trim().toLowerCase();
      if (lb.is_deleted || lbStage === 'cancelled' || lbStage === 'not interested') return false;
    }
    return true;
  });

  // Deduplicate by linked_booking_id or normalized phone, keeping the latest scheduled_date
  const dedupMap = new Map();
  for (const f of activeDue) {
    const key = f.linked_booking_id || normalizePhone(f.phone) || f.record_id;
    const prev = dedupMap.get(key);
    if (!prev || String(f.scheduled_date || '') >= String(prev.scheduled_date || '')) {
      dedupMap.set(key, f);
    }
  }
  const uniqueList = Array.from(dedupMap.values());
  return uniqueList;
}

async function renderFollowups() {
  const [followups, bookings, owner] = await Promise.all([getAll('followups'), getAll('bookings'), isOwner()]);
  const today = localTodayIso();
  const targetDate = followupFilterDate || today;
  const uniqueList = getDueFollowupsForDate(followups, bookings, targetDate, today);


  const makeupItems = [];
  const membershipItems = [];
  for (const f of uniqueList) {
    const linkedBooking = bookings.find(b => b.record_id === f.linked_booking_id) ||
      bookings.find(b => !b.is_deleted && normalizePhone(b.phone) && normalizePhone(b.phone) === normalizePhone(f.phone));
    if (linkedBooking && isMembershipRecord(linkedBooking)) {
      membershipItems.push({ f, b: linkedBooking });
    } else {
      makeupItems.push({ f, b: linkedBooking || null });
    }
  }

  makeupItems.sort((x, y) =>
    String((x.b && x.b.date) || '9999-12-31').localeCompare(String((y.b && y.b.date) || '9999-12-31')) ||
    String(x.f.scheduled_date || '').localeCompare(String(y.f.scheduled_date || ''))
  );

  membershipItems.sort((x, y) => {
    const xDate = String((x.b && x.b.date) || '').trim();
    const yDate = String((y.b && y.b.date) || '').trim();
    if (xDate && yDate) {
      return xDate.localeCompare(yDate) || String(x.f.scheduled_date || '').localeCompare(String(y.f.scheduled_date || ''));
    }
    if (xDate && !yDate) return -1;
    if (!xDate && yDate) return 1;
    return String(x.f.scheduled_date || '').localeCompare(String(y.f.scheduled_date || ''));
  });

  const renderCard = ({ f, b }) => {
    const openId = b ? b.record_id : '';
    const isOverdue = f.scheduled_date && String(f.scheduled_date) < today;
    const badgeHtml = isOverdue
      ? `<span class="badge prob-Red">Overdue</span>`
      : `<span class="badge prob-Yellow">${f.scheduled_date === today ? 'Today' : formatDateShort(f.scheduled_date)}</span>`;
    const visitDateLabel = b && b.date ? formatDateShort(b.date) : 'Set Visit Date';
    const visitDateHtml = b
      ? `<button type="button" class="vt-blink-visit" data-open-visit-form="${b.record_id}" title="Tap to edit planned salon visit date & follow-up">${visitDateLabel}</button>`
      : '';
    return `
      <div class="card" ${openId ? `style="cursor:pointer" data-open-booking="${openId}"` : ''}>
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
          <strong>${f.customer_name}</strong>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px" onclick="event.stopPropagation()">
            ${visitDateHtml}
            ${badgeHtml}
          </div>
        </div>
        <div style="font-size:13px;margin:4px 0">Follow-up: ${formatDateShort(f.scheduled_date)} • Phone: ${f.phone || '-'}</div>
        ${b ? `<div style="font-size:12px;color:var(--muted)">${isMembershipRecord(b) ? 'Membership' : 'Booking Date: ' + formatDateShort(b.date)} • ${b.service || ''}</div>` : ''}
        <div style="font-size:13px;color:var(--muted)">${f.notes || ''}</div>
        <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap" onclick="event.stopPropagation()">
          <a class="btn btn-sm btn-outline" href="tel:${f.phone}">Call</a>
          <a class="btn btn-sm btn-gold" target="_blank" href="${waLink(f.phone)}">WhatsApp</a>
          ${owner ? `
            <button class="btn btn-sm prob-Green" data-fu-status="${f.record_id}|Confirmed">Confirm Booking</button>
            <button class="btn btn-sm prob-Red" data-fu-status="${f.record_id}|Rejected">Reject</button>
          ` : ''}
        </div>
      </div>`;
  };

  const makeupHtml = makeupItems.map(renderCard).join('') || '<div class="card">No Makeup follow-ups on this date.</div>';
  const memHtml = membershipItems.map(renderCard).join('') || '<div class="card">No Membership follow-ups on this date.</div>';

  document.getElementById('view-followups').innerHTML = `
    <style>
      @keyframes vtBlinkVisit {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.25; }
      }
      .vt-blink-visit {
        font-size: 20px;
        font-weight: 800;
        padding: 3px 10px;
        border-radius: 999px;
        border: 2px solid #b8860b;
        background: #fff8e1;
        color: #6b0f1a;
        cursor: pointer;
        animation: vtBlinkVisit 1.2s ease-in-out infinite;
        line-height: 1.2;
      }
      .vt-mem-highlight {
        background: linear-gradient(135deg, #3c0d1b, #6e1a33);
        color: #fff;
        border: 2px solid var(--gold);
      }
    </style>
    <div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <div style="display:flex;align-items:center;gap:8px">
        <strong style="font-size:13px">Follow-up Date:</strong>
        <input type="date" id="followupDatePicker" value="${targetDate}" style="width:auto;margin:0;padding:6px 8px" />
      </div>
      <button class="btn btn-sm btn-outline" id="followupTodayBtn">Today</button>
    </div>
    <div class="card"><h3 style="margin:0">Makeup Booking (${makeupItems.length})</h3></div>
    ${makeupHtml}
    <div class="card vt-mem-highlight" style="margin-top:14px"><h3 style="margin:0;color:#ffd54f">★ Membership (${membershipItems.length})</h3></div>
    ${memHtml}`;

  const dp = document.getElementById('followupDatePicker');
  if (dp) {
    dp.onchange = () => {
      followupFilterDate = dp.value || localTodayIso();
      renderFollowups();
    };
  }
  const todayBtn = document.getElementById('followupTodayBtn');
  if (todayBtn) {
    todayBtn.onclick = () => {
      followupFilterDate = localTodayIso();
      renderFollowups();
    };
  }

  document.querySelectorAll('#view-followups [data-open-visit-form]').forEach(btn => {
    btn.onclick = async () => {
      const bId = btn.dataset.openVisitForm;
      await openBookingPopup(bId);
      const fuForm = document.getElementById('modalFollowForm');
      if (fuForm) {
        fuForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
        const visitInput = fuForm.querySelector('input[name="visit_date"]');
        if (visitInput && owner) visitInput.focus();
      }
    };
  });

  document.querySelectorAll('#view-followups [data-open-booking]').forEach(card => {
    card.onclick = () => openBookingPopup(card.dataset.openBooking);
  });

  document.querySelectorAll('[data-fu-status]').forEach(btn => {
    btn.onclick = async () => {
      if (isMutating) return;
      const [id, status] = btn.dataset.fuStatus.split('|');
      const ok = window.confirm(`Are you sure you want to mark this follow-up as "${status}"?`);
      if (!ok) return;
      isMutating = true;
      try {
        const fu = followups.find(x => x.record_id === id);
        if (!fu) return;
        const now = new Date().toISOString();
        const baseRev = Number(fu.revision) || 1;
        const updated = { ...fu, status, completed_at: now, updated_at: now, revision: baseRev + 1 };
        await putRecord('followups', updated);
        await queueOperation('followups', id, baseRev, updated);
        updatePill('Pending Sync');
        renderFollowups();
        triggerBackgroundSync();
      } finally {
        isMutating = false;
      }
    };
  });
}

async function renderCustomers() {
  const [bookings, customers] = await Promise.all([getAll('bookings'), getAll('customers')]);
  const activeBookings = bookings.filter(b =>
    !b.is_deleted &&
    String(b.stage || '').trim().toLowerCase() !== 'cancelled'
  );
  const activeCustomers = customers.filter(c => !c.is_deleted);

  const membershipMap = new Map();
  const makeupMap = new Map();
  const seenPhones = new Set();

  for (const b of activeBookings) {
    const pNorm = normalizePhone(b.phone);
    const key = pNorm || b.record_id;
    if (pNorm) seenPhones.add(pNorm);
    if (isMembershipRecord(b)) {
      if (!membershipMap.has(key)) {
        membershipMap.set(key, {
          name: b.customer_name || 'Unnamed',
          phone: b.phone || '',
          record_id: b.record_id,
          meta: `Stage: ${b.stage || 'New Enquiry'}${b.followup_date ? ' • Follow-up: ' + formatDateShort(b.followup_date) : ''}`
        });
      }
    } else {
      if (!makeupMap.has(key)) {
        makeupMap.set(key, {
          name: b.customer_name || 'Unnamed',
          phone: b.phone || '',
          record_id: b.record_id,
          meta: `${b.service || 'Makeup'}${b.date ? ' • ' + formatDateShort(b.date) : ''} • Stage: ${b.stage || 'Booked'}`
        });
      }
    }
  }

  // Include standalone synced customers not already present in active bookings
  for (const c of activeCustomers) {
    const pNorm = normalizePhone(c.phone);
    if (pNorm && seenPhones.has(pNorm)) continue;
    const key = pNorm || c.record_id;
    if (!makeupMap.has(key)) {
      makeupMap.set(key, {
        name: c.name || 'Unnamed',
        phone: c.phone || '',
        record_id: '',
        meta: 'Synced customer'
      });
    }
  }

  const membershipList = Array.from(membershipMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  const makeupList = Array.from(makeupMap.values()).sort((a, b) => a.name.localeCompare(b.name));

  const renderRow = (c) => `
    <div style="padding:10px 0;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;gap:8px;cursor:pointer" data-cust-open="${c.record_id || ''}" data-cust-name="${encodeURIComponent(c.name || '')}" data-cust-phone="${encodeURIComponent(c.phone || '')}" data-cust-meta="${encodeURIComponent(c.meta || '')}">
      <div>
        <strong>${c.name}</strong> — ${c.phone || '-'}
        <div style="font-size:12px;color:var(--muted)">${c.meta}</div>
      </div>
      ${c.phone ? `<a class="btn btn-sm btn-outline" href="tel:${c.phone}" onclick="event.stopPropagation()">Call</a>` : ''}
    </div>`;

  document.getElementById('view-customers').innerHTML = `
    <div class="card">
      <h3 style="margin-top:0">Membership (${membershipList.length})</h3>
      ${membershipList.map(renderRow).join('') || '<div style="font-size:13px;color:var(--muted)">No membership customers yet.</div>'}
    </div>
    <div class="card">
      <h3 style="margin-top:0">Makeup (${makeupList.length})</h3>
      ${makeupList.map(renderRow).join('') || '<div style="font-size:13px;color:var(--muted)">No makeup customers yet.</div>'}
    </div>`;

  document.querySelectorAll('#view-customers [data-cust-open]').forEach(el => {
    el.onclick = () => {
      const recId = el.dataset.custOpen;
      const phone = decodeURIComponent(el.dataset.custPhone || '');
      const resolved = resolveBookingRecord(activeBookings, recId, phone);
      if (resolved) {
        openBookingPopup(resolved.record_id);
      } else {
        openCustomerContactPopup({
          name: decodeURIComponent(el.dataset.custName || 'Customer'),
          phone,
          meta: decodeURIComponent(el.dataset.custMeta || 'Synced customer')
        });
      }
    };
  });
}

async function renderSync() {
  const [url, lastSync, queue, owner] = await Promise.all([
    getSetting('apps_script_url', ''), getSetting('last_sync_at', 'Never'),
    getAll('sync_queue'), isOwner()
  ]);

  document.getElementById('view-sync').innerHTML = `
    <div class="card">
      <h3 style="margin-top:0">Synchronisation Status</h3>
      <p><strong>Status:</strong> ${syncStatus}<br><strong>Last Sync:</strong> ${lastSync === 'Never' ? 'Never' : formatDateShort(lastSync)}<br><strong>Pending Operations:</strong> ${queue.length}</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button class="btn btn-gold" id="syncNowBtn">Sync Now</button>
        <button class="btn btn-outline" id="exportBtn">Export JSON Backup</button>
        <button class="btn btn-outline" id="importBtn">Import JSON Backup</button>
        <input type="file" id="importFileInput" accept=".json,application/json" style="display:none" />
      </div>
    </div>
    <div class="card">
      <h3 style="margin-top:0">Connection & Owner Auth</h3>
      <input id="apiUrlInput" value="${url}" placeholder="https://script.google.com/macros/s/.../exec" />
      <input id="viewKeyInput" placeholder="View Key (optional)" />
      <input id="ownerPinInput" type="password" placeholder="Owner Passphrase (primary device only)" />
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" id="saveConnBtn">Save URL</button>
        <button class="btn btn-gold" id="loginOwnerBtn">${owner ? 'Re-authenticate Owner' : 'Unlock Owner Mode'}</button>
      </div>
    </div>`;

  document.getElementById('syncNowBtn').onclick = () => runSync(updatePill).then(renderSync);
  document.getElementById('exportBtn').onclick = async () => {
    const snapshot = {
      exported_at: new Date().toISOString(),
      customers: await getAll('customers'),
      bookings: await getAll('bookings'),
      followups: await getAll('followups'),
      communications: await getAll('communications'),
      staff: await getAll('staff')
    };
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `velvet-tress-backup-${localTodayIso()}.json`;
    a.click();
  };
  document.getElementById('importBtn').onclick = () => {
    const fileInput = document.getElementById('importFileInput');
    if (fileInput) {
      fileInput.value = '';
      fileInput.click();
    }
  };
  document.getElementById('importFileInput').onchange = async e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const snapshot = JSON.parse(text);
      const stores = ['customers', 'bookings', 'followups', 'communications', 'staff'];
      let importedCount = 0;
      for (const store of stores) {
        const rows = snapshot[store];
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
          if (!row || !row.record_id) continue;
          await putRecord(store, row);
          importedCount++;
        }
      }
      alert(`Backup imported successfully (${importedCount} records restored).`);
      renderSync();
      renderActive();
    } catch (err) {
      alert('Failed to import JSON backup: ' + err.message);
    }
  };
  document.getElementById('saveConnBtn').onclick = async () => {
    await setSetting('apps_script_url', document.getElementById('apiUrlInput').value.trim());
    await setSetting('view_key', document.getElementById('viewKeyInput').value.trim());
    alert('Saved.');
  };
  document.getElementById('loginOwnerBtn').onclick = async () => {
    const apiUrl = document.getElementById('apiUrlInput').value.trim();
    const pin = document.getElementById('ownerPinInput').value.trim();
    if (!apiUrl || !pin) return alert('Enter Apps Script URL and Owner Passphrase.');
    await setSetting('apps_script_url', apiUrl);
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'login_owner', pin })
    });
    const data = await res.json();
    if (data.ok && data.token) {
      await setSetting('owner_token', data.token);
      alert('Owner access enabled.');
      renderSync();
    } else {
      alert(data.error || 'Authentication failed.');
    }
  };
}

function switchTab(tab, resetMode = true) {
  activeTab = tab;
  if (tab !== 'dashboard') {
    membershipListOpen = false;
  }
  if (tab !== 'bookings') {
    bookingFilter = 'ALL';
    bookingViewMode = 'full';
  } else if (resetMode) {
    bookingFilter = 'ALL';
    bookingViewMode = 'full';
  }
  if (tab === 'calendar') {
    const now = new Date();
    calMonthDate = new Date(now.getFullYear(), now.getMonth(), 1);
    selectedCalDate = localTodayIso();
  }
  if (tab === 'followups') {
    followupFilterDate = localTodayIso();
  }
  document.querySelectorAll('main section').forEach(s => s.classList.add('hidden'));
  const target = document.getElementById('view-' + activeTab);
  if (target) target.classList.remove('hidden');
  document.querySelectorAll('nav.bottom-nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === activeTab));
  if (tab !== 'dashboard') pushAppHistoryState(tab);
  renderActive();
}

function renderActive() {
  if (activeTab === 'dashboard') renderDashboard();
  if (activeTab === 'bookings') renderBookings();
  if (activeTab === 'calendar') renderCalendar();
  if (activeTab === 'followups') renderFollowups();
  if (activeTab === 'customers') renderCustomers();
  if (activeTab === 'sync') renderSync();
}

document.querySelectorAll('nav.bottom-nav button').forEach(btn => {
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const nav = document.querySelector('nav.bottom-nav');
    if (nav) nav.classList.remove('collapsed');
    switchTab(btn.dataset.tab);
  });
});

window.addEventListener('online', () => { updatePill('Syncing'); triggerBackgroundSync(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && navigator.onLine) triggerBackgroundSync(); });
window.addEventListener('offline', () => updatePill('Offline'));
window.addEventListener('popstate', () => {
  isHandlingPopstate = true;
  try {
    if (closeOpenModals()) {
      // Modal closed on Back
    } else if (activeTab !== 'dashboard') {
      switchTab('dashboard');
    }
    try { history.pushState({ vtGuard: true, tab: activeTab }, '', location.href); } catch (_) {}
  } finally {
    isHandlingPopstate = false;
  }
});

(async function init() {
  try { await openDB(); } catch (err) { showBanner('IndexedDB error: ' + err.message); }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  try {
    const storage = await requestPersistentStorage();
    if (!storage.persisted) showBanner('Note: Persistent storage not granted. Install via Share -> Add to Home Screen.');
  } catch (_) {}


function injectGlobalNavStyles() {
  if (document.getElementById('vtGlobalNavStyle')) return;
  const st = document.createElement('style');
  st.id = 'vtGlobalNavStyle';
  st.textContent = `
    body, main, .card, p, div, span, li, label {
      font-size: 16px;
      font-weight: 600;
    }
    h1, h2, h3, strong {
      font-weight: 800;
    }
    h3 {
      font-size: 20px;
    }
    input, select, textarea {
      font-size: 16px !important;
      font-weight: 600 !important;
    }
    .btn, button {
      font-weight: 700 !important;
    }
    .btn-sm {
      font-size: 14px !important;
    }
    .cal-day .day-num {
      font-size: 15px;
      font-weight: 800;
    }
    .cal-dot {
      font-size: 11px;
      font-weight: 700;
    }
    main {
      padding-bottom: calc(96px + env(safe-area-inset-bottom, 12px));
    }
    nav.bottom-nav {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      transform: translateY(0);
      transition: transform 0.25s cubic-bezier(0.22, 1, 0.36, 1);
      z-index: 50;
      padding-top: 10px;
      padding-bottom: max(env(safe-area-inset-bottom, 10px), 10px);
    }
    nav.bottom-nav::before {
      content: '';
      position: absolute;
      top: 4px;
      left: 50%;
      transform: translateX(-50%);
      width: 44px;
      height: 4px;
      border-radius: 999px;
      background: rgba(212, 175, 55, 0.8);
      pointer-events: none;
    }
    nav.bottom-nav.collapsed {
      transform: translateY(calc(100% - 26px));
    }
  `;
  document.head.appendChild(st);
}

function initBottomNavPullUp() {
  const nav = document.querySelector('nav.bottom-nav');
  if (!nav) return;
  let startY = null;
  let moved = false;
  nav.addEventListener('touchstart', e => {
    startY = e.touches[0].clientY;
    moved = false;
  }, { passive: true });
  nav.addEventListener('touchmove', e => {
    if (startY === null) return;
    const dy = startY - e.touches[0].clientY;
    if (Math.abs(dy) > 12) moved = true;
    if (dy > 16) nav.classList.remove('collapsed');
    else if (dy < -16) nav.classList.add('collapsed');
  }, { passive: true });
  nav.addEventListener('touchend', () => { startY = null; }, { passive: true });
  nav.addEventListener('click', e => {
    if (moved) { moved = false; return; }
    if (e.target.closest('button')) return;
    nav.classList.toggle('collapsed');
  });
}

  initIdleWatcher();
  injectGlobalNavStyles();
  initBottomNavPullUp();
  seedBackGuard();
  await autoCompletePastConfirmed();
  switchTab('dashboard');
  runSync(updatePill);
})();
