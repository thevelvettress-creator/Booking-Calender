import {
  openDB, requestPersistentStorage, putRecord, getAll, getSetting, setSetting
} from './db.js';
import { uuid, queueOperation, runSync } from './sync.js';

let syncStatus = navigator.onLine ? 'Setup Required' : 'Offline';
let activeTab = 'dashboard';
let bookingFilter = 'ALL'; // ALL | Green | Red | Yellow
let calMonthDate = new Date();
calMonthDate.setDate(1);
let selectedCalDate = new Date().toISOString().slice(0, 10);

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

function waLink(phone, text) {
  const digits = String(phone || '').replace(/\D/g, '');
  const intl = digits.length === 10 ? '91' + digits : digits;
  return `https://wa.me/${intl}?text=${encodeURIComponent(text)}`;
}

async function isOwner() {
  try {
    return Boolean(await getSetting('owner_token', ''));
  } catch (_) {
    return false;
  }
}

function sortByDateAsc(list) {
  return [...list].sort((a, b) =>
    String(a.date || '').localeCompare(String(b.date || '')) ||
    String(a.start_time || '').localeCompare(String(b.start_time || ''))
  );
}

function isConfirmedBooking(b) {
  return b.stage === 'Booked' || b.probability === 'Green';
}

function isLikelyBooking(b) {
  return b.stage !== 'Booked' && b.stage !== 'Cancelled' && b.probability === 'Red';
}

function isLessPossibleBooking(b) {
  return b.stage !== 'Booked' && b.stage !== 'Cancelled' && b.probability === 'Yellow';
}

function formatTimeOpt(t) {
  return t ? t : 'Not set';
}

function formatDurOpt(d) {
  return d ? `${d}m` : 'Optional';
}

async function updateBookingShift(recordId, nextStage, nextProb) {
  const bookings = await getAll('bookings');
  const existing = bookings.find(b => b.record_id === recordId);
  if (!existing) return;
  const now = new Date().toISOString();
  const baseRev = Number(existing.revision) || 1;
  const discussions = Array.isArray(existing.discussions) ? [...existing.discussions] : [];
  discussions.push({
    id: uuid(),
    date: now.slice(0, 10),
    time: now.slice(11, 16),
    note: `Shifted status to ${nextStage} (${nextProb})`
  });
  const updated = {
    ...existing,
    stage: nextStage,
    probability: nextProb,
    discussions,
    revision: baseRev + 1,
    updated_at: now,
    source: 'PWA'
  };
  await putRecord('bookings', updated);
  await queueOperation('bookings', recordId, baseRev, updated);
  updatePill('Pending Sync');
  await runSync(updatePill);
  renderActive();
}

async function openNewBookingModal() {
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  if (!owner) {
    alert('Unlock Owner Mode in Sync & Settings to create bookings.');
    return;
  }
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
      <input name="service" placeholder="Service *" required />
      <label style="font-size:12px;color:var(--muted)">Date *</label>
      <input name="date" type="date" value="${selectedCalDate}" required />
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
            <option>Cancelled</option>
            <option>No-show</option>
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
  document.getElementById('closeNewBookingBtn').onclick = () => modal.classList.add('hidden');
  modal.onclick = e => { if (e.target === modal) modal.classList.add('hidden'); };

  document.getElementById('newBookingForm').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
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
      service: fd.get('service'),
      date: fd.get('date'),
      start_time: fd.get('start_time') || '',
      duration_min: durVal ? Number(durVal) : '',
      staff: fd.get('staff') || '',
      stage: fd.get('stage'),
      probability: fd.get('probability'),
      notes: fd.get('notes') || '',
      discussions: [],
      created_at: now,
      updated_at: now,
      source: 'PWA',
      is_deleted: false
    };
    await putRecord('bookings', record);
    await queueOperation('bookings', id, 0, record);
    modal.classList.add('hidden');
    updatePill('Pending Sync');
    await runSync(updatePill);
    renderActive();
  };
}

async function openBookingPopup(recordId) {
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  const b = bookings.find(item => item.record_id === recordId);
  if (!b) return;
  const discussions = Array.isArray(b.discussions) ? [...b.discussions] : [];
  discussions.sort((x, y) => String(x.date || '').localeCompare(String(y.date || '')));

  const modal = document.getElementById('bookingModal');
  const body = document.getElementById('bookingModalBody');
  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">
      <h3 style="margin:0">${b.booking_code || 'Booking'} — ${b.customer_name}</h3>
      <button class="btn btn-sm btn-outline" id="closeModalBtn">Close</button>
    </div>
    <div class="card booking-card-${b.probability || 'Green'}" style="margin-bottom:10px">
      <p style="font-size:13px;margin:0;line-height:1.5">
        <strong>Phone:</strong> ${b.phone || '-'}<br>
        <strong>Service:</strong> ${b.service || '-'}<br>
        <strong>Date:</strong> ${b.date || '-'}<br>
        <strong>Time:</strong> ${formatTimeOpt(b.start_time)} • <strong>Duration:</strong> ${formatDurOpt(b.duration_min)}<br>
        <strong>Staff:</strong> ${b.staff || 'Unassigned'}<br>
        <strong>Stage:</strong> ${b.stage || 'Booked'}<br>
        <strong>Notes:</strong> ${b.notes || '-'}
      </p>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
      <a class="btn btn-sm btn-outline" href="tel:${b.phone}">Call</a>
      <a class="btn btn-sm btn-gold" target="_blank" href="${waLink(b.phone, `Hello ${b.customer_name}, regarding your ${b.service} appointment at THE VELVET TRESS on ${b.date}.`)}">WhatsApp</a>
      ${owner ? `
        <button class="btn btn-sm prob-Green" id="shiftBookedBtn">Shift → Booked</button>
        <button class="btn btn-sm prob-Red" id="shiftLikelyBtn">Shift → Likely</button>
      ` : ''}
    </div>
    ${owner ? `
      <form id="modalFollowForm" style="border-top:1px solid var(--border);padding-top:10px;margin-top:8px">
        <strong>Add Follow-up Date & Discussion</strong>
        <input type="date" name="followup_date" value="${b.followup_date || ''}" required />
        <textarea name="discussion" placeholder="What was discussed with the customer?" required></textarea>
        <button class="btn btn-gold btn-sm" type="submit">Save Follow-up & Discussion</button>
      </form>
    ` : ''}
    <div style="margin-top:12px">
      <strong>Discussion History (Date-wise)</strong>
      <div style="margin-top:6px">
        ${discussions.map(d => `
          <div class="disc-item">
            <strong>${d.date || ''} ${d.time || ''}</strong>
            <div>${d.note || ''}</div>
          </div>
        `).join('') || '<div style="font-size:12px;color:var(--muted)">No discussions recorded yet.</div>'}
      </div>
    </div>
  `;
  modal.classList.remove('hidden');
  document.getElementById('closeModalBtn').onclick = () => modal.classList.add('hidden');
  modal.onclick = e => { if (e.target === modal) modal.classList.add('hidden'); };

  const shiftBooked = document.getElementById('shiftBookedBtn');
  if (shiftBooked) shiftBooked.onclick = () => { modal.classList.add('hidden'); updateBookingShift(b.record_id, 'Booked', 'Green'); };
  const shiftLikely = document.getElementById('shiftLikelyBtn');
  if (shiftLikely) shiftLikely.onclick = () => { modal.classList.add('hidden'); updateBookingShift(b.record_id, 'New Enquiry', 'Red'); };

  const fuForm = document.getElementById('modalFollowForm');
  if (fuForm) {
    fuForm.onsubmit = async e => {
      e.preventDefault();
      const fd = new FormData(fuForm);
      const fuDate = fd.get('followup_date');
      const note = fd.get('discussion');
      const now = new Date().toISOString();
      const baseRev = Number(b.revision) || 1;
      const nextDisc = [...discussions, { id: uuid(), date: now.slice(0, 10), time: now.slice(11, 16), note }];
      const updatedBooking = { ...b, followup_date: fuDate, discussions: nextDisc, revision: baseRev + 1, updated_at: now, source: 'PWA' };
      await putRecord('bookings', updatedBooking);
      await queueOperation('bookings', b.record_id, baseRev, updatedBooking);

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

      updatePill('Pending Sync');
      await runSync(updatePill);
      openBookingPopup(b.record_id);
      renderActive();
    };
  }
}

async function renderDashboard() {
  const [bookings, followups] = await Promise.all([getAll('bookings'), getAll('followups')]);
  const active = bookings.filter(b => !b.is_deleted && b.stage !== 'Cancelled');
  const today = new Date().toISOString().slice(0, 10);

  const confirmedCount = active.filter(isConfirmedBooking).length;
  const likelyCount = active.filter(isLikelyBooking).length;
  const lessCount = active.filter(isLessPossibleBooking).length;
  const dueFollowCount = followups.filter(f => !f.is_deleted && !['Completed', 'Confirmed', 'Rejected', 'Rescheduled'].includes(f.status || '') && String(f.scheduled_date || '') <= today).length;

  document.getElementById('view-dashboard').innerHTML = `
    <div class="card dashboard-card">
      <div class="circle-ring">
        <div class="circle-center-label">THE<br>VELVET<br>TRESS</div>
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
          <span class="count">${active.length}</span>
          <span class="label">Calendar</span>
        </button>
        <button class="circle-btn c-followup pos-4" id="cFollowup">
          <span class="count">${dueFollowCount}</span>
          <span class="label">Today's Follow-up</span>
        </button>
      </div>
    </div>
  `;

  document.getElementById('cConfirm').onclick = () => { bookingFilter = 'Green'; switchTab('bookings'); };
  document.getElementById('cLikely').onclick = () => { bookingFilter = 'Red'; switchTab('bookings'); };
  document.getElementById('cLess').onclick = () => { bookingFilter = 'Yellow'; switchTab('bookings'); };
  document.getElementById('cCalendar').onclick = () => switchTab('calendar');
  document.getElementById('cFollowup').onclick = () => switchTab('followups');
}

async function renderBookings() {
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  const active = bookings.filter(b => !b.is_deleted && b.stage !== 'Cancelled');

  let filtered = active;
  let heading = 'All Bookings';
  if (bookingFilter === 'Green') {
    filtered = active.filter(isConfirmedBooking);
    heading = 'Confirmed Bookings';
  } else if (bookingFilter === 'Red') {
    filtered = active.filter(isLikelyBooking);
    heading = 'Likely to Confirm';
  } else if (bookingFilter === 'Yellow') {
    filtered = active.filter(isLessPossibleBooking);
    heading = 'Less Possible Bookings';
  }
  const list = sortByDateAsc(filtered);

  const filterBar = `
    <div class="card">
      <div class="filter-bar">
        <button class="filter-btn ${bookingFilter === 'ALL' ? 'active' : ''}" data-f="ALL">All</button>
        <button class="filter-btn ${bookingFilter === 'Green' ? 'active' : ''}" data-f="Green">Confirmed</button>
        <button class="filter-btn ${bookingFilter === 'Red' ? 'active' : ''}" data-f="Red">Likely</button>
        <button class="filter-btn ${bookingFilter === 'Yellow' ? 'active' : ''}" data-f="Yellow">Less Possible</button>
      </div>
    </div>
  `;

  const topBar = `
    <div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:8px">
      <h3 style="margin:0">${heading} (${list.length})</h3>
      ${owner ? `<button class="btn btn-gold btn-sm" id="openNewBookingBtn">+ New Booking</button>` : ''}
    </div>
  `;

  const rowsHtml = list.map(b => `
    <div class="card booking-card-${b.probability || 'Green'}" style="cursor:pointer" data-open="${b.record_id}">
      <strong>${b.date || ''} ${b.start_time ? '• ' + b.start_time : ''} — ${b.customer_name}</strong>
      <div style="font-size:13px;margin:4px 0">${b.booking_code || ''} • ${b.service} • ${b.staff || 'Unassigned'}</div>
      <div style="font-size:12px;opacity:0.85">Stage: ${b.stage || 'Booked'}</div>
      <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap" onclick="event.stopPropagation()">
        <a class="btn btn-sm btn-outline" href="tel:${b.phone}">Call</a>
        <a class="btn btn-sm btn-gold" target="_blank" href="${waLink(b.phone, `Hello ${b.customer_name}, confirming your ${b.service} appointment at THE VELVET TRESS on ${b.date}.`)}">WhatsApp</a>
        ${owner && b.probability === 'Red' ? `<button class="btn btn-sm prob-Green" data-shift="${b.record_id}|Booked|Green">Shift → Booked</button>` : ''}
        ${owner && b.probability === 'Yellow' ? `<button class="btn btn-sm prob-Red" data-shift="${b.record_id}|New Enquiry|Red">Shift → Likely</button><button class="btn btn-sm prob-Green" data-shift="${b.record_id}|Booked|Green">Shift → Booked</button>` : ''}
      </div>
    </div>`).join('') || '<div class="card">No bookings in this category.</div>';

  document.getElementById('view-bookings').innerHTML = filterBar + topBar + rowsHtml;

  document.querySelectorAll('#view-bookings [data-f]').forEach(btn => {
    btn.onclick = () => { bookingFilter = btn.dataset.f; renderBookings(); };
  });
  const newBtn = document.getElementById('openNewBookingBtn');
  if (newBtn) newBtn.onclick = openNewBookingModal;

  document.querySelectorAll('#view-bookings [data-open]').forEach(card => {
    card.onclick = () => openBookingPopup(card.dataset.open);
  });
  document.querySelectorAll('#view-bookings [data-shift]').forEach(btn => {
    btn.onclick = () => {
      const [id, st, pr] = btn.dataset.shift.split('|');
      updateBookingShift(id, st, pr);
    };
  });
}

async function renderCalendar() {
  const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
  const active = bookings.filter(b => !b.is_deleted && b.stage !== 'Cancelled');

  const year = calMonthDate.getFullYear();
  const month = calMonthDate.getMonth();
  const firstDow = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const monthLabel = calMonthDate.toLocaleString('en-US', { month: 'long', year: 'numeric' });

  let cells = '';
  ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].forEach(d => { cells += `<div class="cal-dow">${d}</div>`; });
  for (let i = 0; i < firstDow; i++) cells += `<div class="cal-day" style="opacity:0.35"></div>`;

  for (let day = 1; day <= daysInMonth; day++) {
    const iso = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const dayBookings = active.filter(b => b.date === iso);
    const dots = dayBookings.slice(0, 3).map(b =>
      `<div class="cal-dot prob-${b.probability || 'Green'}">${b.start_time ? b.start_time + ' ' : ''}${b.customer_name}</div>`
    ).join('');
    const more = dayBookings.length > 3 ? `<div style="font-size:9px;color:var(--muted)">+${dayBookings.length - 3} more</div>` : '';
    cells += `
      <div class="cal-day ${iso === selectedCalDate ? 'selected' : ''}" data-date="${iso}">
        <div class="day-num">${day}</div>
        ${dots}${more}
      </div>`;
  }

  const dayList = sortByDateAsc(active.filter(b => b.date === selectedCalDate));
  const dayCards = dayList.map(b => `
    <div class="card booking-card-${b.probability || 'Green'}" style="cursor:pointer" data-open="${b.record_id}">
      <strong>${b.start_time ? b.start_time + ' — ' : ''}${b.customer_name}</strong>
      <div style="font-size:13px">${b.service} • ${b.staff || 'Unassigned'} • Stage: ${b.stage || 'Booked'}</div>
      ${owner ? `
        <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap" onclick="event.stopPropagation()">
          ${b.probability === 'Red' ? `<button class="btn btn-sm prob-Green" data-shift="${b.record_id}|Booked|Green">Shift → Booked</button>` : ''}
          ${b.probability === 'Yellow' ? `<button class="btn btn-sm prob-Red" data-shift="${b.record_id}|New Enquiry|Red">Shift → Likely</button><button class="btn btn-sm prob-Green" data-shift="${b.record_id}|Booked|Green">Shift → Booked</button>` : ''}
        </div>` : ''}
    </div>`).join('') || '<div class="card">No bookings on this date.</div>';

  document.getElementById('view-calendar').innerHTML = `
    <div class="card cal-swipe-area" id="calSwipeBox">
      <div class="cal-header">
        <button class="btn btn-sm btn-outline" id="prevMonthBtn">Prev</button>
        <strong>${monthLabel}</strong>
        <button class="btn btn-sm btn-outline" id="nextMonthBtn">Next</button>
      </div>
      <div class="cal-hint">Swipe/scroll left for previous month • Swipe/scroll right for next month</div>
      <div class="cal-grid">${cells}</div>
    </div>
    <div class="card"><h3 style="margin:0">Bookings on ${selectedCalDate} (${dayList.length})</h3></div>
    ${dayCards}`;

  document.getElementById('prevMonthBtn').onclick = () => { calMonthDate.setMonth(calMonthDate.getMonth() - 1); renderCalendar(); };
  document.getElementById('nextMonthBtn').onclick = () => { calMonthDate.setMonth(calMonthDate.getMonth() + 1); renderCalendar(); };

  // Swipe left = previous month, swipe right = next month (plus horizontal wheel)
  const swipeBox = document.getElementById('calSwipeBox');
  let touchStartX = null;
  swipeBox.addEventListener('touchstart', e => {
    touchStartX = e.changedTouches[0].clientX;
  }, { passive: true });
  swipeBox.addEventListener('touchend', e => {
    if (touchStartX === null) return;
    const dx = e.changedTouches[0].clientX - touchStartX;
    touchStartX = null;
    if (dx < -45) {
      calMonthDate.setMonth(calMonthDate.getMonth() - 1);
      renderCalendar();
    } else if (dx > 45) {
      calMonthDate.setMonth(calMonthDate.getMonth() + 1);
      renderCalendar();
    }
  }, { passive: true });

  let wheelLock = false;
  swipeBox.addEventListener('wheel', e => {
    if (Math.abs(e.deltaX) > 30 && !wheelLock) {
      wheelLock = true;
      if (e.deltaX < 0) calMonthDate.setMonth(calMonthDate.getMonth() - 1);
      else calMonthDate.setMonth(calMonthDate.getMonth() + 1);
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
      const [id, st, pr] = btn.dataset.shift.split('|');
      updateBookingShift(id, st, pr);
    };
  });
}

async function renderFollowups() {
  const [followups, owner] = await Promise.all([getAll('followups'), isOwner()]);
  const today = new Date().toISOString().slice(0, 10);

  const list = followups
    .filter(f => !f.is_deleted && !['Completed', 'Confirmed', 'Rejected', 'Rescheduled'].includes(f.status || '') && String(f.scheduled_date || '') <= today)
    .sort((a, b) => String(a.scheduled_date || '').localeCompare(String(b.scheduled_date || '')));

  const cards = list.map(f => {
    const overdue = String(f.scheduled_date || '') < today;
    return `
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>${f.customer_name}</strong>
          <span class="badge ${overdue ? 'prob-Red' : 'prob-Yellow'}">${overdue ? 'Past Due' : 'Today'}</span>
        </div>
        <div style="font-size:13px;margin:4px 0">Date: ${f.scheduled_date || '-'} • Phone: ${f.phone || '-'}</div>
        <div style="font-size:13px;color:var(--muted)">${f.notes || ''}</div>
        <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">
          <a class="btn btn-sm btn-outline" href="tel:${f.phone}">Call</a>
          <a class="btn btn-sm btn-gold" target="_blank" href="${waLink(f.phone, `Hello ${f.customer_name}, following up from THE VELVET TRESS, Rewari.`)}">WhatsApp</a>
          ${owner ? `
            <button class="btn btn-sm prob-Green" data-fu-status="${f.record_id}|Confirmed">Confirm Booking</button>
            <button class="btn btn-sm prob-Red" data-fu-status="${f.record_id}|Rejected">Reject</button>
            <button class="btn btn-sm btn-outline" data-fu-next="${f.record_id}">Assign Next Follow-up</button>
          ` : ''}
        </div>
        <div class="hidden" id="nextBox-${f.record_id}" style="margin-top:8px">
          <input type="date" id="nextDate-${f.record_id}" value="${today}" />
          <input type="text" id="nextNote-${f.record_id}" placeholder="Discussion note for next follow-up" />
          <button class="btn btn-sm btn-gold" data-fu-save="${f.record_id}">Save Next Follow-up</button>
        </div>
      </div>`;
  }).join('') || '<div class="card">No pending today or past-due follow-ups.</div>';

  document.getElementById('view-followups').innerHTML = `
    <div class="card"><h3 style="margin:0">Today's & Past Unfollowed Follow-ups (${list.length})</h3></div>
    ${cards}`;

  document.querySelectorAll('[data-fu-status]').forEach(btn => {
    btn.onclick = async () => {
      const [id, status] = btn.dataset.fuStatus.split('|');
      const fu = followups.find(x => x.record_id === id);
      if (!fu) return;
      const now = new Date().toISOString();
      const baseRev = Number(fu.revision) || 1;
      const updated = { ...fu, status, completed_at: now, updated_at: now, revision: baseRev + 1 };
      await putRecord('followups', updated);
      await queueOperation('followups', id, baseRev, updated);
      await runSync(updatePill);
      renderFollowups();
    };
  });

  document.querySelectorAll('[data-fu-next]').forEach(btn => {
    btn.onclick = () => {
      const box = document.getElementById('nextBox-' + btn.dataset.fuNext);
      if (box) box.classList.toggle('hidden');
    };
  });

  document.querySelectorAll('[data-fu-save]').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.dataset.fuSave;
      const fu = followups.find(x => x.record_id === id);
      if (!fu) return;
      const nextDate = document.getElementById('nextDate-' + id).value;
      const nextNote = document.getElementById('nextNote-' + id).value;
      const now = new Date().toISOString();
      const baseRev = Number(fu.revision) || 1;
      const oldUpdated = { ...fu, status: 'Rescheduled', updated_at: now, revision: baseRev + 1 };
      await putRecord('followups', oldUpdated);
      await queueOperation('followups', id, baseRev, oldUpdated);

      const newId = uuid();
      const newFu = {
        record_id: newId, revision: 1,
        customer_name: fu.customer_name, phone: fu.phone,
        scheduled_date: nextDate, scheduled_time: fu.scheduled_time || '11:00',
        staff: fu.staff || '', status: 'Pending',
        linked_booking_id: fu.linked_booking_id || '',
        notes: nextNote || fu.notes || '',
        created_at: now, updated_at: now, is_deleted: false
      };
      await putRecord('followups', newFu);
      await queueOperation('followups', newId, 0, newFu);
      await runSync(updatePill);
      renderFollowups();
    };
  });
}

async function renderCustomers() {
  const customers = (await getAll('customers')).filter(c => !c.is_deleted);
  document.getElementById('view-customers').innerHTML = `
    <div class="card">
      <h3 style="margin-top:0">Customers (${customers.length})</h3>
      ${customers.map(c => `<div style="padding:8px 0;border-bottom:1px solid var(--border)"><strong>${c.name}</strong> — ${c.phone}</div>`).join('') || 'No customers synced yet.'}
    </div>`;
}

async function renderSync() {
  const [url, lastSync, queue, owner] = await Promise.all([
    getSetting('apps_script_url', ''), getSetting('last_sync_at', 'Never'),
    getAll('sync_queue'), isOwner()
  ]);

  document.getElementById('view-sync').innerHTML = `
    <div class="card">
      <h3 style="margin-top:0">Synchronisation Status</h3>
      <p><strong>Status:</strong> ${syncStatus}<br><strong>Last Sync:</strong> ${lastSync}<br><strong>Pending Operations:</strong> ${queue.length}</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-gold" id="syncNowBtn">Sync Now</button>
        <button class="btn btn-outline" id="exportBtn">Export JSON Backup</button>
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
    a.download = `velvet-tress-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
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

function switchTab(tab) {
  activeTab = tab;
  if (tab !== 'bookings') bookingFilter = 'ALL';
  document.querySelectorAll('main section').forEach(s => s.classList.add('hidden'));
  const target = document.getElementById('view-' + activeTab);
  if (target) target.classList.remove('hidden');
  document.querySelectorAll('nav.bottom-nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === activeTab));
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
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

window.addEventListener('online', () => { updatePill('Syncing'); runSync(updatePill); });
window.addEventListener('offline', () => updatePill('Offline'));

(async function init() {
  try { await openDB(); } catch (err) { showBanner('IndexedDB error: ' + err.message); }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  try {
    const storage = await requestPersistentStorage();
    if (!storage.persisted) showBanner('Note: Persistent storage not granted. Install via Share -> Add to Home Screen.');
  } catch (_) {}
  switchTab('dashboard');
  runSync(updatePill);
})();
