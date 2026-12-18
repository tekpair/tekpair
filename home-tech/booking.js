import { catalog, price, startTime, today } from '../supabase/functions/_shared/residential.mjs';
import { api } from './api.js';

const byId = id => document.getElementById(id);
const form = byId('visit');
const fields = form.elements;
const panels = [...form.querySelectorAll('fieldset')];
const next = byId('next');
const steps = document.querySelector('.steps');
const params = new URLSearchParams(location.search);
const token = params.get('token');
const invite = params.get('invite');
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const usd = cents => money.format(cents / 100);
let step = 1;
let busy = false;
let requestId;
let quote;
let invitation;
let promo = '';
let slotsRequest = 0;
let statusTimer;
let resumeTimer;

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function row(list, label, value, className = '') {
  const pair = document.createElement('div');
  pair.className = className;
  pair.append(element('dt', label), element('dd', value));
  list.append(pair);
}

function clock(time) {
  const [hours, minutes] = time.split(':');
  return (hours % 12 || 12) + ':' + minutes + (hours >= 12 ? ' PM' : ' AM');
}

function appointment({ date, time }) {
  if (!date || !time) return '';
  const day = new Date(date + 'T12:00Z').toLocaleDateString('en-US', {
    timeZone: 'America/New_York', dateStyle: 'medium'
  });
  return day + ' at ' + clock(time) + ' ET';
}

function data() {
  if (invitation) return invitation;
  const payload = { promo };
  for (const name of ['firstName', 'lastName', 'email', 'phone', 'address', 'date', 'time',
                      'category', 'service', 'brand', 'description']) {
    payload[name] = fields[name].value.trim();
  }
  if (fields.devices.value) payload.devices = fields.devices.valueAsNumber;
  return payload;
}

function renderServices(selected = '') {
  const items = catalog[fields.category.value];
  fields.service.disabled = !items;
  fields.service.replaceChildren(new Option(items ? 'Select a service' : 'Choose a category first', ''));
  if (!items) return;
  for (const [service, cost] of Object.entries(items)) {
    fields.service.add(new Option(service + ' — ' + usd(cost), service));
  }
  fields.service.value = selected;
}

function renderCatalog() {
  const normalize = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const filter = normalize(byId('search').value);
  const list = byId('catalog');
  list.replaceChildren();
  for (const [category, items] of Object.entries(catalog)) {
    const matches = Object.entries(items).filter(([service]) => normalize(category + ' ' + service).includes(filter));
    if (!matches.length) continue;
    const group = document.createElement('details');
    group.open = Boolean(filter);
    const title = element('summary', category);
    title.append(element('span', 'From ' + usd(Math.min(...matches.map(([, cost]) => cost)))));
    group.append(title);
    for (const [service, cost] of matches) {
      const button = element('button', service);
      button.type = 'button';
      button.append(element('strong', usd(cost)));
      button.addEventListener('click', () => {
        fields.category.value = category;
        renderServices(service);
        resetQuote();
        step = 1;
        location.hash = 'book';
      });
      group.append(button);
    }
    list.append(group);
  }
  byId('no-results').hidden = Boolean(list.children.length);
}

function renderEstimate(visit = data(), estimate = quote?.estimate, miles = quote?.miles) {
  const amounts = estimate ?? price({ ...visit, promo: '' });
  const list = byId('estimate');
  byId('when').textContent = appointment(visit);
  list.replaceChildren();
  row(list, visit.service || 'Starting price', amounts.base ? usd(amounts.base) : 'At step 2');
  for (const [key, label] of [['sameDay', 'Same day'], ['afterHours', 'After hours'],
                              ['weekend', 'Weekend'], ['labor', 'Additional labor']]) {
    if (amounts[key]) row(list, label, usd(amounts[key]));
  }
  const travel = miles != null ? 'Travel (' + miles + ' mi)' : 'Travel';
  row(list, travel, estimate ? usd(amounts.travel) : 'At review');
  if (amounts.discount) row(list, 'HOLIDAY10', '−' + usd(amounts.discount), 'saving');
  if (estimate) row(list, 'Estimated sales tax', usd(amounts.tax));
  row(list, estimate ? 'Estimated total' : 'Estimate before travel & tax',
      amounts.base ? usd(amounts.total) : '—', 'total');
  row(list, 'Booking deposit', usd(amounts.deposit));
  if (amounts.base) row(list, 'Estimated balance after deposit', usd(amounts.balance));
}

function renderReview() {
  const visit = data();
  const review = byId('review');
  review.replaceChildren();
  function group(title, targetStep, details) {
    const heading = element('h3', title);
    if (!invite) {
      const edit = element('button', 'Edit');
      edit.type = 'button';
      edit.className = 'text-action';
      edit.setAttribute('aria-label', 'Edit ' + title);
      edit.addEventListener('click', () => showStep(targetStep));
      heading.append(edit);
    }
    const list = document.createElement('dl');
    for (const [label, value] of Object.entries(details)) row(list, label, value || '—');
    review.append(heading, list);
  }
  group('Appointment', 1, {
    Name: visit.firstName + ' ' + visit.lastName, Email: visit.email,
    Phone: visit.phone, Address: visit.address, 'Date & time': appointment(visit)
  });
  group('Service', 2, {
    Category: visit.category, Service: visit.service, 'Brand & model': visit.brand, Devices: visit.devices
  });
  group('Details', 3, { Description: visit.description, Attachment: fields.photo.files[0]?.name });
  if (invite) review.append(element('p', 'Reference ' + visit.reference + '. Contact Tekpair if you need to make changes.'));
  byId('offer').hidden = Boolean(invite);
  if (invite) byId('hold').textContent = 'Complete checkout by the deadline in your invitation email.';
}

function resetQuote() {
  const hadQuote = Boolean(quote);
  quote = null;
  requestId = undefined;
  promo = '';
  fields.accepted.checked = false;
  byId('promo-result').textContent = '';
  byId('apply').textContent = 'Apply';
  if (hadQuote) renderEstimate();
}

function updateButtons() {
  const label = ['Continue', 'Continue', 'Review visit', 'Continue to deposit', 'Pay $35 with Square'];
  if (step === 4 && !quote) label[3] = 'Refresh estimate';
  next.textContent = busy ? 'Please wait…' : label[step - 1] || '';
  next.disabled = busy || (step === 1 && fields.time.disabled) || (step === 5 && !fields.accepted.checked);
  byId('back').disabled = busy;
  byId('apply').disabled = busy;
}

function showStep(number) {
  step = number;
  byId('error').textContent = '';
  byId('back').hidden = Boolean(invite) && step === 4;
  panels.forEach((panel, index) => {
    panel.disabled = index + 1 !== step;
    panel.hidden = panel.disabled;
  });
  [...steps.children].forEach((item, index) => {
    item.classList.toggle('done', index + 1 < step);
    item.removeAttribute('aria-current');
    if (index + 1 === step) item.setAttribute('aria-current', 'step');
  });
  steps.dataset.label = 'Step ' + step + ' of 6 · ' + steps.children[step - 1].textContent;
  byId('controls').hidden = step === 6;
  byId('result').hidden = step !== 6;
  byId('summary').hidden = step === 6;
  if (step === 1) {
    fields.date.min = today();
    if (fields.date.value) loadTimes();
  }
  if (step === 4) renderReview();
  if (step === 5) fields.accepted.checked = false;
  if (step < 6) renderEstimate();
  updateButtons();
  byId('book-title').textContent = step === 6 ? 'Appointment status' : invite ? 'Your invitation' : 'Book a visit';
  byId('book-title').focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

async function loadTimes() {
  const date = fields.date.value;
  const previous = fields.time.value;
  const currentRequest = ++slotsRequest;
  const message = byId('slot-status');
  fields.date.min = today();
  const canLoad = date && fields.date.validity.valid;
  fields.time.disabled = true;
  fields.time.replaceChildren(new Option(canLoad ? 'Checking times…' : 'Choose a date first', ''));
  byId('reload').hidden = true;
  message.classList.remove('problem');
  message.textContent = '';
  updateButtons();
  if (!canLoad) return;
  try {
    const { times } = await api('availability', { date });
    if (slotsRequest !== currentRequest) return;
    const open = times.filter(time => startTime(date, time) > Date.now());
    fields.time.replaceChildren(new Option(open.length ? 'Select a time' : 'No times available', ''));
    for (const time of open) fields.time.add(new Option(clock(time), time));
    fields.time.disabled = !open.length;
    if (open.includes(previous)) fields.time.value = previous;
    if (!open.length) message.textContent = 'This date has no available times. Choose another day.';
    else if (previous && !fields.time.value) message.textContent = 'That time is no longer available. Please select another.';
  } catch (error) {
    if (slotsRequest !== currentRequest) return;
    fields.time.replaceChildren(new Option('Unavailable', ''));
    message.classList.add('problem');
    message.textContent = error.message;
    byId('reload').hidden = false;
  } finally {
    if (slotsRequest === currentRequest) {
      updateButtons();
      renderEstimate();
    }
  }
}

// Disable elapsed times even when the same-day form is left open.
function expireTimes() {
  if (step !== 1 || byId('book').hidden) return;
  fields.date.min = today();
  const date = fields.date.value;
  for (const option of fields.time.options) {
    if (!option.value || startTime(date, option.value) > Date.now()) continue;
    option.disabled = true;
    if (option.selected) {
      fields.time.value = '';
      resetQuote();
      byId('slot-status').textContent = 'That time has passed. Please choose a new appointment.';
      renderEstimate();
    }
  }
}

async function withProgress(action) {
  if (busy) return;
  busy = true;
  byId('error').textContent = '';
  const active = panels[step - 1];
  active.disabled = true;
  updateButtons();
  try {
    await action();
  } catch (error) {
    byId('error').textContent = error.message;
    byId('error').scrollIntoView({ block: 'nearest' });
  } finally {
    busy = false;
    active.disabled = active.hidden;
    updateButtons();
  }
}

function checkPhoto() {
  const file = fields.photo.files[0];
  byId('remove').hidden = !file;
  const valid = !file || (file.size > 0 && file.size <= 3 * 1024 * 1024 &&
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.type));
  fields.photo.setCustomValidity(valid ? '' : 'Upload a JPEG, PNG or WebP image up to 3 MB.');
  fields.photo.reportValidity();
}

function attachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: reader.result });
    reader.onerror = () => reject(new Error('Could not read the photo. Go back and select it again.'));
    reader.readAsDataURL(file);
  });
}

async function applyPromo() {
  const code = fields.promo.value.trim().toUpperCase();
  const remove = code === promo && Boolean(promo);
  const result = byId('promo-result');
  result.classList.remove('problem');
  result.textContent = '';
  if (!code && !promo) {
    result.textContent = 'Enter a code first.';
    return;
  }
  try {
    const requested = remove ? '' : code;
    quote = await api('quote', { ...data(), promo: requested });
    promo = requested;
    fields.promo.value = promo;
    requestId = undefined;
    byId('apply').textContent = promo ? 'Remove' : 'Apply';
    result.textContent = promo ? promo + ' applied. You save ' + usd(quote.estimate.discount) + '.' : 'Code removed.';
    renderEstimate();
  } catch (error) {
    result.classList.add('problem');
    result.textContent = error.message + (promo ? ' ' + promo + ' is still applied.' : '');
  }
  result.scrollIntoView({ block: 'nearest' });
}

async function checkout() {
  if (!fields.accepted.checked) return;
  let payment;
  if (invite) {
    payment = await api('accept', { token: invite, accepted: true });
  } else {
    requestId ??= crypto.randomUUID();
    const payload = { ...data(), accepted: true, quote: quote.quote, requestId };
    const file = fields.photo.files[0];
    if (file) payload.attachment = await attachment(file);
    payment = await api('checkout', payload);
  }
  const url = new URL(payment.url);
  if (url.protocol !== 'https:') throw new Error('Square checkout is unavailable.');
  // A browser Back from Square must check the existing hold, not submit another deposit.
  history.replaceState({ checkout: url.href }, '', '?token=' + encodeURIComponent(payment.token));
  location.assign(url.href);
}

async function refreshEstimate() {
  quote = await api('quote', data());
  renderEstimate();
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (busy || step === 6) return;
  if (!invite && !(startTime(fields.date.value, fields.time.value) > Date.now())) {
    showStep(1);
    byId('error').textContent = 'Choose an available appointment in the future.';
    return;
  }
  if (step === 1) {
    // A time shown earlier may have been taken while the customer filled in the form.
    withProgress(async () => {
      await loadTimes();
      if (fields.time.value) showStep(2);
      else byId('slot-status').scrollIntoView({ block: 'center' });
    });
    return;
  }
  if (step === 2) {
    showStep(3);
    return;
  }
  withProgress(async () => {
    if (step === 3) {
      quote = await api('quote', data());
      showStep(4);
    } else if (step === 4) {
      if (!invite && fields.promo.value.trim().toUpperCase() !== promo) {
        await applyPromo();
        return;
      }
      if (quote) showStep(5);
      else await refreshEstimate();
    } else {
      await checkout();
    }
  });
});

form.addEventListener('input', event => {
  byId('error').textContent = '';
  const field = event.target;
  if (field === fields.accepted) {
    updateButtons();
  } else if (field === fields.promo) {
    byId('promo-result').textContent = '';
    byId('apply').textContent = promo && field.value.trim().toUpperCase() === promo ? 'Remove' : 'Apply';
  } else {
    resetQuote();
    if (field === fields.phone) {
      const digits = field.value.replace(/\D/g, '');
      const valid = /^[0-9+().\s-]+$/.test(field.value) && /^1?\d{10}$/.test(digits);
      field.setCustomValidity(valid ? '' : 'Provide your 10-digit phone number with area code.');
    }
    if (field === fields.address) {
      field.setCustomValidity(/\b\d{5}(-\d{4})?\b/.test(field.value) ? '' : 'Include your street, city, state and ZIP code.');
    }
    if (field === fields.email) {
      field.setCustomValidity(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(field.value) ? '' : 'Enter a valid email address.');
    }
    if ([fields.firstName, fields.lastName].includes(field)) {
      field.setCustomValidity(field.value.trim() ? '' : 'Please enter this information.');
    }
  }
});

fields.category.addEventListener('change', () => {
  renderServices();
  renderEstimate();
});
fields.service.addEventListener('change', () => renderEstimate());
fields.time.addEventListener('focus', expireTimes);
fields.time.addEventListener('change', () => renderEstimate());
fields.date.addEventListener('change', () => {
  fields.time.value = '';
  loadTimes();
  renderEstimate();
});
fields.photo.addEventListener('change', checkPhoto);
byId('remove').addEventListener('click', () => {
  fields.photo.value = '';
  checkPhoto();
  resetQuote();
});
byId('reload').addEventListener('click', loadTimes);
byId('apply').addEventListener('click', () => withProgress(applyPromo));
byId('back').addEventListener('click', () => {
  if (step === 1) {
    location.hash = 'overview';
    return;
  }
  showStep(step - 1);
  if (step === 4 && !invite) {
    // Quotes expire. Back from checkout must let the customer review a fresh estimate.
    quote = null;
    renderEstimate();
    withProgress(refreshEstimate);
  }
});

function resultMessage(title, description) {
  byId('status-title').textContent = title;
  byId('status-text').textContent = description;
}

function describeStatus({ status, payment }) {
  if (['cancelled', 'expired'].includes(status)) {
    const outcome = {
      refunded: 'Your $35 deposit has been refunded.',
      refunding: 'Your $35 refund is being processed.',
      retained: 'Your $35 deposit was retained under the cancellation policy.'
    };
    if (status === 'cancelled') {
      resultMessage('Appointment cancelled', outcome[payment] || 'Contact Tekpair with questions about the cancellation.');
    } else {
      resultMessage('Appointment unconfirmed', outcome[payment] || 'The hold expired or payment failed. Contact Tekpair if Square shows a charge.');
    }
  } else if (status === 'completed') {
    resultMessage('Visit completed', 'Thank you for choosing Tekpair. Contact us with any questions about your service.');
  } else if (status === 'confirmed' && payment === 'paid') {
    resultMessage('Appointment confirmed', 'Your $35 deposit is credited. Check your email for the visit details and preparation instructions.');
  } else if (status === 'pending' && payment === 'paid') {
    resultMessage('Awaiting Tekpair approval', 'We received your $35 deposit. We’ll email you when your appointment is confirmed.');
  } else {
    resultMessage('Checking your deposit', 'Your appointment is unconfirmed. Refresh to check the latest payment status or contact Tekpair before making another payment.');
  }
}

async function loadResult(attempt = 0) {
  clearTimeout(statusTimer);
  clearTimeout(resumeTimer);
  const resume = byId('resume');
  resume.hidden = true;
  byId('refresh').disabled = true;
  try {
    if (invite && !token) {
      invitation = await api('invitation', { token: invite });
      quote = invitation;
      showStep(4);
      return;
    }
    const visit = await api('status', { token });
    describeStatus(visit);
    const receipt = byId('receipt');
    receipt.replaceChildren();
    row(receipt, 'Reference', visit.reference);
    row(receipt, 'Date & time', appointment(visit));
    row(receipt, 'Service', visit.service);
    row(receipt, 'Deposit', visit.payment);
    if (visit.status === 'completed' && visit.outstanding != null) {
      row(receipt, 'Invoice balance', usd(visit.outstanding));
    }
    // Only the history entry that initiated checkout can resume its own unpaid hold.
    const remaining = Date.parse(visit.holdUntil) - Date.now();
    if (visit.status === 'checkout' && visit.payment === 'unpaid' && remaining > 0 && history.state?.checkout) {
      resume.href = history.state.checkout;
      resume.hidden = false;
      resumeTimer = setTimeout(() => { resume.hidden = true; }, remaining);
    }
    byId('summary').hidden = !visit.estimate || ['cancelled', 'expired'].includes(visit.status);
    if (!byId('summary').hidden) renderEstimate(visit, visit.estimate, visit.miles);
    if (attempt < 6 && ['checkout', 'pending'].includes(visit.status) && visit.payment !== 'failed') {
      statusTimer = setTimeout(() => loadResult(attempt + 1), 5000);
    }
  } catch (error) {
    resultMessage(invite ? 'Unable to load your visit' : 'Unable to verify your status', error.message);
  } finally {
    byId('refresh').disabled = false;
  }
}

function route() {
  const booking = location.hash === '#book' || Boolean(invite || token);
  byId('overview').hidden = booking;
  byId('book').hidden = !booking;
  byId('nav-book').hidden = booking;
  if (invite || token) {
    document.querySelector('.nav-pricing').href = './#pricing';
    showStep(6);
    resultMessage('Loading your visit…', '');
    loadResult();
  } else if (booking) {
    showStep(step);
  } else if (location.hash === '#pricing') {
    byId('pricing').scrollIntoView();
  } else {
    window.scrollTo(0, 0);
  }
}

for (const category of Object.keys(catalog)) fields.category.add(new Option(category, category));
byId('holiday').hidden = today() < '2026-12-17' || today() > '2026-12-31';
byId('search').addEventListener('input', renderCatalog);
document.querySelector('.skip').addEventListener('click', event => {
  event.preventDefault();
  byId('main').focus();
});
byId('refresh').addEventListener('click', () => loadResult());
window.addEventListener('hashchange', route);
window.addEventListener('pageshow', event => {
  if (event.persisted && new URLSearchParams(location.search).get('token') !== token) location.reload();
});
setInterval(expireTimes, 15000);
document.addEventListener('visibilitychange', expireTimes);
renderCatalog();
route();
