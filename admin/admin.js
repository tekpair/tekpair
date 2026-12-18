import { api, isLoggedIn, login, logout } from '../home-tech/api.js';
import { catalog, price, startTime, today } from '../supabase/functions/_shared/residential.mjs';

const $ = selector => document.querySelector(selector);
const signIn = $('#login');
const visits = $('#visits');
const filters = $('#filters');
const detail = $('#detail');
const change = $('#change');
const manual = $('#manual');
const invite = $('#manual form');
const statuses = {
  pending: 'Needs approval', confirmed: 'Confirmed', invited: 'Invitation sent',
  checkout: 'Checking out', completed: 'Completed', cancelled: 'Cancelled', expired: 'Expired'
};
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = cents => currency.format(cents / 100);
const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short'
});
const when = value => value ? eastern.format(new Date(value)) : '—';
const appointment = visit => when(startTime(visit.date, visit.time));
function invoiceDue(visit) {
  const nextDay = new Date(visit.date + 'T12:00:00Z');
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  return nextDay.toLocaleDateString('en-US', { timeZone: 'UTC', dateStyle: 'medium' });
}
const name = visit => [visit.firstName, visit.lastName].join(' ');
const clock = time => {
  const [hour, minute] = time.split(':').map(Number);
  return (hour % 12 || 12) + ':' + String(minute).padStart(2, '0') + (hour < 12 ? ' AM' : ' PM');
};
let bookings = [];
let selected;
let action;
let invitation;

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function describe(list, fields) {
  list.replaceChildren();
  for (const [title, value] of fields) {
    if (value == null || value === '') continue;
    list.append(element('dt', title), element('dd', value));
  }
  return list;
}

function pricing(list, estimate, promo) {
  return describe(list, [
    ['Starting price', money(estimate.base)],
    ['Same day', estimate.sameDay ? money(estimate.sameDay) : null],
    ['After hours', estimate.afterHours ? money(estimate.afterHours) : null],
    ['Weekend', estimate.weekend ? money(estimate.weekend) : null],
    ['Travel', money(estimate.travel)],
    ['Extra labor', money(estimate.labor)],
    [promo, estimate.discount ? money(-estimate.discount) : null],
    ['Tax', money(estimate.tax)],
    ['Total', money(estimate.total)],
    ['Deposit', money(estimate.deposit)],
    ['After deposit', money(estimate.balance)]
  ]);
}

function message(container, value = '') {
  const alert = container.querySelector('[role=alert]');
  alert.textContent = value;
  if (value) alert.scrollIntoView({ block: 'nearest' });
}

function signOut(reason) {
  logout();
  bookings = [];
  selected = invitation = null;
  for (const dialog of [manual, detail]) dialog.close();
  for (const form of [signIn, invite, change, filters]) form.reset();
  for (const id of ['list', 'count', 'name', 'reference', 'history', 'info', 'cost', 'square', 'attachment', 'preview', 'quote']) {
    $('#' + id).replaceChildren();
  }
  $('#invoice').removeAttribute('href');
  $('#photo').removeAttribute('src');
  visits.hidden = $('#logout').hidden = true;
  signIn.hidden = false;
  message(signIn, reason);
}

function report(error, container) {
  if ([401, 403].includes(error.status) && container !== signIn) {
    signOut('Sign in with an authorized staff account to continue.');
  } else {
    message(container, error.message);
  }
}

function renderList() {
  const { search, status, date } = filters.elements;
  const term = search.value.toLowerCase().trim();
  const matching = bookings.filter(visit => {
    if (status.value && visit.status !== status.value) return false;
    if (date.value && visit.date !== date.value) return false;
    return [visit.reference, name(visit), visit.email, visit.phone, visit.address, visit.service]
      .join(' ').toLowerCase().includes(term);
  });
  $('#count').textContent = matching.length + (matching.length === 1 ? ' visit' : ' visits');
  const list = $('#list');
  list.replaceChildren();
  if (!matching.length) list.append(element('p', 'No visits found.'));
  for (const visit of matching) {
    const row = element('button', '');
    row.className = 'visit';
    const customer = element('span', name(visit));
    customer.append(element('small', visit.reference));
    const state = element('span', statuses[visit.status]);
    state.dataset.status = visit.status;
    if (visit.sync !== 'ok') {
      const sync = element('small', 'Sync ' + visit.sync);
      sync.dataset.sync = visit.sync;
      state.append(sync);
    }
    const payment = element('span', visit.payment);
    payment.dataset.status = visit.payment;
    row.append(element('span', appointment(visit)), customer, element('span', visit.service), state, payment);
    row.addEventListener('click', () => openVisit(visit));
    list.append(row);
  }
}

async function refresh(result = '') {
  $('#refresh').disabled = true;
  $('#visits [role=status]').textContent = result;
  message(visits);
  try {
    const response = await api('staffList');
    if (!isLoggedIn()) return;
    bookings = response.bookings;
    renderList();
    signIn.hidden = true;
    visits.hidden = $('#logout').hidden = false;
  } catch (error) {
    if (visits.hidden) signOut(error.message);
    else report(error, visits);
  } finally {
    $('#refresh').disabled = false;
  }
}

signIn.addEventListener('submit', async event => {
  event.preventDefault();
  const button = signIn.querySelector('button');
  button.disabled = true;
  message(signIn);
  try {
    await login(signIn.elements.email.value.trim(), signIn.elements.password.value);
    await refresh();
  } catch (error) {
    report(error, signIn);
  } finally {
    signIn.reset();
    button.disabled = false;
  }
});
$('#logout').onclick = () => signOut();
$('#refresh').onclick = () => refresh();
filters.oninput = renderList;
filters.onsubmit = event => event.preventDefault();
filters.onreset = () => queueMicrotask(renderList);
for (const [value, label] of Object.entries(statuses)) filters.elements.status.add(new Option(label, value));

function openVisit(visit) {
  selected = visit;
  message(detail);
  $('#reference').textContent = visit.reference + ' · ' + statuses[visit.status];
  $('#name').textContent = name(visit);
  describe($('#info'), [
    ['Start (ET)', appointment(visit)], ['Service', visit.service], ['Category', visit.category],
    ['Address', visit.address], ['One-way miles', visit.miles], ['Phone', visit.phone],
    ['Email', visit.email], ['Device', visit.brand], ['Devices', visit.devices], ['Issue', visit.description],
    ['Extra time', visit.units * 30 + ' min'], ['Created (ET)', when(visit.createdAt)],
    ['Accepted (ET)', when(visit.acceptedAt)],
    ['Hold until (ET)', ['invited', 'checkout'].includes(visit.status) ? when(visit.holdUntil) : null],
    ['Approved by', visit.approvedBy],
    ['Reschedule consent', visit.permissionAt && when(visit.permissionAt)],
    ['Labor approval', visit.verbalApprovalAt && when(visit.verbalApprovalAt)],
    ['Cancellation', visit.cancellation]
  ]);
  $('#photo').hidden = true;
  $('#photo').removeAttribute('src');
  $('#attachment').hidden = !visit.attachment;
  $('#attachment').textContent = 'Open ' + visit.attachment;
  pricing($('#cost'), visit.estimate, visit.promo);
  describe($('#square'), [
    ['Deposit status', visit.payment], ['Payment ID', visit.paymentId], ['Paid (ET)', visit.paidAt && when(visit.paidAt)],
    ['Refund ID', visit.refundId], ['Invoice status', visit.invoiceStatus], ['Invoice ID', visit.invoiceId],
    ['Invoice paid', visit.invoicePaid != null && visit.status === 'completed' ? money(visit.invoicePaid) : null],
    ['Outstanding', visit.outstanding != null && visit.sync === 'ok' ? money(visit.outstanding) : null],
    ['Invoice due', ['confirmed', 'completed'].includes(visit.status) ? invoiceDue(visit) : null],
    ['Sync', visit.sync]
  ]);
  const invoice = $('#invoice');
  invoice.hidden = !visit.invoiceUrl?.startsWith('https://');
  invoice.removeAttribute('href');
  if (!invoice.hidden) invoice.href = visit.invoiceUrl;
  $('#history').replaceChildren();
  for (const entry of [...visit.history].reverse()) {
    const item = element('li', entry.action);
    if (entry.reason) item.append(element('p', entry.reason));
    const snapshot = [entry.date && appointment(entry), entry.payment, entry.total != null && money(entry.total)];
    if (entry.units != null) snapshot.push(entry.units * 30 + ' min extra');
    item.append(element('small', snapshot.filter(Boolean).join(' · ')));
    item.append(element('small', when(entry.at) + ' ET · ' + entry.actor));
    $('#history').append(item);
  }
  renderActions();
  detail.showModal();
  detail.scrollTop = 0;
}

$('#attachment').onclick = async () => {
  const { reference } = selected;
  const button = $('#attachment');
  button.disabled = true;
  message(detail);
  try {
    const { url } = await api('attachment', { reference });
    if (detail.open && selected?.reference === reference) {
      if (!/^data:image\/(jpeg|png|webp);base64,/.test(url)) throw new Error('Unable to display that image.');
      $('#photo').src = url;
      $('#photo').hidden = false;
      button.hidden = true;
    }
  } catch (error) {
    report(error, detail);
  } finally {
    button.disabled = false;
  }
};

// A response for a previously selected date must never populate the current form.
const requests = new WeakMap();
async function availability(form, reference) {
  const { date, time } = form.elements;
  const panel = form.closest('dialog');
  const request = Symbol();
  requests.set(form, request);
  message(panel);
  time.replaceChildren(new Option(date.value ? 'Checking availability…' : 'Choose a date first', ''));
  time.disabled = true;
  if (!date.value || !date.validity.valid) return;
  try {
    const { times } = await api('availability', { date: date.value, reference });
    if (requests.get(form) !== request) return;
    const options = times.filter(value => startTime(date.value, value) > Date.now() &&
      (!reference || date.value !== selected.date || value !== selected.time));
    time.replaceChildren(new Option(options.length ? 'Choose a start time' : 'No times available', ''));
    for (const value of options) time.add(new Option(clock(value), value));
    time.disabled = !options.length;
  } catch (error) {
    if (requests.get(form) === request) {
      time.replaceChildren(new Option('Choose a date again', ''));
      report(error, panel);
    }
  }
}

// Keep same-day choices current even if a technician leaves a dialog open.
function disablePastTimes(form) {
  const { date, time } = form.elements;
  date.min = today();
  for (const option of time.options) {
    if (!option.value || startTime(date.value, option.value) > Date.now()) continue;
    option.disabled = true;
    if (option.selected) {
      time.value = '';
      if (form === invite) editInvitation();
      else fields.time.onchange();
      message(form.closest('dialog'), 'That start time has passed. Choose another time.');
    }
  }
}

setInterval(() => {
  if (manual.open && !manual.inert) disablePastTimes(invite);
  if (detail.open && !detail.inert && !change.hidden && action === 'reschedule') disablePastTimes(change);
}, 15000);

const labels = {
  approve: 'Approve visit', reschedule: 'Reschedule', labor: 'Adjust labor',
  complete: 'Complete visit', cancel: 'Cancel visit', retry: 'Retry sync'
};

function untilVisit() {
  return startTime(selected.date, selected.time) - Date.now();
}

function renderActions() {
  change.hidden = true;
  const actions = $('#actions');
  actions.replaceChildren();
  const { status, payment, sync } = selected;
  function add(key) {
    const button = element('button', labels[key]);
    if (key === 'cancel') button.className = 'danger';
    else if (key !== 'approve') button.className = 'quiet';
    button.onclick = () => editVisit(key);
    actions.append(button);
  }
  if (sync === 'ok') {
    if (status === 'pending' && payment === 'paid' && untilVisit() > 0) add('approve');
    if (status === 'confirmed') {
      if (untilVisit() > 0) add('reschedule');
      add('labor');
      if (untilVisit() <= 0) add('complete');
    }
    if (['invited', 'checkout', 'pending', 'confirmed'].includes(status)) add('cancel');
  }
  if (sync === 'error') add('retry');
  $('#controls').hidden = !actions.childElementCount;
}

const day = 24 * 60 * 60 * 1000;
const fields = change.elements;
const notices = {
  approve: 'Confirm the visit and notify the customer after checking the location, scope and availability.',
  complete: 'Check all labor before publishing the final Square invoice. The balance is due one calendar day after the visit.',
  retry: 'Retry the outstanding updates for this visit.',
  cancel: 'Release the time slot and notify the customer.'
};

function editVisit(key) {
  action = key;
  change.reset();
  message(detail);
  change.hidden = false;
  for (const section of change.querySelectorAll('fieldset')) {
    section.hidden = section.disabled = section.id !== action;
  }
  fields.reason.disabled = fields.reason.parentElement.hidden = !['reschedule', 'labor', 'cancel'].includes(action);
  const submit = $('#change [type=submit]');
  submit.textContent = action === 'complete' ? 'Publish invoice' : labels[action];
  submit.className = action === 'cancel' ? 'danger' : '';
  $('#notice').textContent = notices[action] || '';
  $('#preview').replaceChildren();
  if (key === 'reschedule') {
    fields.date.min = today();
    fields.exception.disabled = fields.exception.parentElement.hidden = untilVisit() >= day;
    availability(change, selected.reference);
  }
  if (key === 'labor') fields.units.value = selected.units;
  if (key === 'cancel') {
    fields.kind.querySelector('[value=no-show]').disabled = selected.status !== 'confirmed' || untilVisit() > -15 * 60000;
    fields.kind.onchange();
  }
  change.querySelector('input:enabled, select:enabled, button').focus();
  change.scrollIntoView({ block: 'nearest' });
}

$('#discard').onclick = () => {
  message(detail);
  renderActions();
  $('#actions button')?.focus();
};

function preview() {
  const container = $('#preview');
  container.replaceChildren();
  message(detail);
  const updated = { ...selected };
  if (action === 'labor') {
    if (!fields.units.validity.valid) return;
    updated.units = fields.units.valueAsNumber;
  } else if (action === 'reschedule') {
    if (!fields.time.value) return;
    updated.date = fields.date.value;
    updated.time = fields.time.value;
    updated.scheduledOn = today();
    if (updated.date > '2027-01-15') updated.promo = '';
  }
  try {
    container.append(pricing(element('dl', ''), price(updated), updated.promo));
    if (action === 'reschedule') container.append(element('p', 'Invoice due ' + invoiceDue(updated)));
    if (selected.promo && !updated.promo) {
      container.append(element('p', 'This date is past the HOLIDAY10 deadline. The discount will be removed.'));
    }
  } catch (error) {
    report(error, detail);
  }
}

fields.date.onchange = () => {
  fields.permission.checked = false;
  $('#preview').replaceChildren();
  availability(change, selected.reference);
};
fields.time.onchange = () => {
  fields.permission.checked = false;
  preview();
};
fields.units.oninput = () => {
  fields.approved.checked = false;
  preview();
};
fields.kind.onchange = () => {
  fields.refund.checked = false;
  const refund = fields.kind.value === 'tekpair' || (fields.kind.value === 'customer' && untilVisit() >= day);
  const paid = selected.payment === 'paid' && fields.kind.value;
  fields.refund.parentElement.hidden = !paid || refund;
  $('#policy').textContent = !paid ? '' : refund
    ? 'The $35 deposit will be refunded.'
    : 'The default is to retain the $35 deposit where permitted.';
};

function changes() {
  const payload = { reference: selected.reference, revision: selected.revision };
  if (!fields.reason.disabled) {
    payload.reason = fields.reason.value.trim();
    if (!payload.reason) throw new Error('Enter a reason for the change.');
  }
  if (action === 'cancel') {
    payload.kind = fields.kind.value;
    payload.exception = fields.refund.checked;
  }
  if (action === 'reschedule') {
    payload.date = fields.date.value;
    payload.time = fields.time.value;
    payload.permission = fields.permission.checked;
    payload.exception = fields.exception.checked;
    if (!payload.time) throw new Error('Choose an available time.');
    if (untilVisit() < day && !payload.exception) {
      fields.exception.disabled = fields.exception.parentElement.hidden = false;
      throw new Error('Rescheduling within 24 hours requires a documented exception.');
    }
  }
  if (action === 'labor') {
    payload.units = fields.units.valueAsNumber;
    payload.approved = fields.approved.checked;
    if (payload.units === selected.units) throw new Error('Enter a new total for additional labor.');
  }
  return payload;
}

for (const dialog of [manual, detail]) {
  dialog.querySelector('.close').onclick = () => dialog.close();
  dialog.oncancel = event => {
    if (dialog.inert) event.preventDefault();
  };
}

async function submit(dialog, operation) {
  if (dialog.inert) return;
  message(dialog);
  const button = dialog.querySelector('[type=submit]');
  const text = button.textContent;
  button.textContent = 'Saving…';
  dialog.inert = true;
  try {
    const result = await operation();
    if (result) {
      dialog.close();
      await refresh(result);
    }
  } catch (error) {
    report(error, dialog);
  } finally {
    dialog.inert = false;
    if (button.textContent === 'Saving…') button.textContent = text;
  }
}

change.onsubmit = event => {
  event.preventDefault();
  submit(detail, async () => {
    const result = await api(action, changes());
    if (result.sync === 'error') {
      return 'Visit ' + selected.reference + ' saved. Sync failed. Open the visit to retry.';
    }
    return 'Visit ' + selected.reference + ' updated.';
  });
};

const newFields = invite.elements;
for (const category of Object.keys(catalog)) newFields.category.add(new Option(category, category));

newFields.date.onchange = () => availability(invite);
newFields.category.onchange = () => {
  const service = newFields.service;
  service.disabled = !newFields.category.value;
  service.replaceChildren(new Option(service.disabled ? 'Choose a category first' : 'Choose a service', ''));
  for (const [title, cents] of Object.entries(catalog[newFields.category.value] || {})) {
    service.add(new Option(title + ' · ' + money(cents), title));
  }
};

function editInvitation() {
  invitation = null;
  $('#fields').disabled = false;
  $('#quote').hidden = $('#edit').hidden = true;
  $('#manual [type=submit]').textContent = 'Review estimate';
  message(manual);
  manual.scrollTop = 0;
}

$('#edit').onclick = editInvitation;
$('#new').onclick = () => {
  editInvitation();
  invite.reset();
  newFields.date.min = today();
  newFields.category.onchange();
  availability(invite);
  manual.showModal();
};

invite.onsubmit = event => {
  event.preventDefault();
  submit(manual, async () => {
    if (invitation) {
      const { reference } = await api('invite', invitation);
      return 'Invitation queued for ' + reference + '.';
    }
    const payload = Object.fromEntries(new FormData(invite));
    if (!payload.time) throw new Error('Choose a date with an available start time.');
    if (payload.devices) payload.devices = Number(payload.devices);
    else delete payload.devices;
    const { quote, miles, estimate } = await api('quote', payload);
    invitation = { ...payload, quote, requestId: crypto.randomUUID() };
    $('#fields').disabled = true;
    $('#quote').hidden = $('#edit').hidden = false;
    $('#quote').replaceChildren(
      element('p', payload.service + ' · ' + payload.email),
      pricing(element('dl', ''), estimate, payload.promo),
      element('p', miles + ' one-way driving miles · ' + appointment(payload) + ' ET')
    );
    $('#manual [type=submit]').textContent = 'Send invitation';
    $('#quote').scrollIntoView({ block: 'nearest' });
  });
};

if (isLoggedIn()) refresh();
else signIn.hidden = false;
