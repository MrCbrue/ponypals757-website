/**
 * PonyPals757 - party request form
 */
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('partyRequestForm');
  if (!form) return;

  const errorBox = document.getElementById('formError');
  const totalEl = document.getElementById('summaryPriceDisplay');
  const totalDetailEl = document.getElementById('summaryDetailsDisplay');
  const submitBtn = document.getElementById('submitBtn');
  const confirmation = document.getElementById('bookingSuccessCard');
  const anotherBtn = document.getElementById('submitAnotherBtn');

  const PACKAGES = {
    'pony-party': { name: 'Pony Party', price: 275, startingAt: true },
    lesson: { name: 'Lesson', price: 65 },
    'pony-play-date': { name: 'Pony Play Date', price: 55 },
    'pony-ride': { name: 'Pony Ride', price: 35 },
    'pony-rental-for-photos': { name: 'Pony Rental for Photos', price: 275 }
  };

  function toLocalISODate(d) {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function formatDate(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US', {
      weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'
    });
  }

  function cssEscape(value) {
    const str = String(value || '');
    return (typeof CSS !== 'undefined' && CSS.escape)
      ? CSS.escape(str)
      : str.replace(/["\\]/g, '\\$&');
  }

  // Earliest bookable date is tomorrow, in the visitor's local time zone
  const dateInput = form.eventDate;
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  dateInput.min = toLocalISODate(tomorrow);

  // ----- Running total -----
  function updateTotal() {
    const pkgInput = form.querySelector('input[name="packageId"]:checked');
    const pkg = PACKAGES[pkgInput?.value] || PACKAGES['pony-party'];

    totalEl.textContent = `$${pkg.price}`;
    totalDetailEl.textContent = pkg.startingAt
      ? `${pkg.name} (starting at $${pkg.price})`
      : pkg.name;
  }

  function clearInvalid(target) {
    if (target.getAttribute('aria-invalid') === 'true') {
      target.removeAttribute('aria-invalid');
    }
  }

  form.addEventListener('change', e => {
    if (e.target.name === 'packageId') updateTotal();
    clearInvalid(e.target);
  });
  form.addEventListener('input', e => clearInvalid(e.target));

  updateTotal();

  // ----- Package table links pre-select the corresponding radio option -----
  document.querySelectorAll('.pick-pkg').forEach(link => {
    link.addEventListener('click', () => {
      const radio = form.querySelector(`input[name="packageId"][value="${cssEscape(link.dataset.pkg)}"]`);
      if (radio) {
        radio.checked = true;
        updateTotal();
      }
    });
  });

  // ----- Validation -----
  function showErrors(messages, fields) {
    form.querySelectorAll('[aria-invalid="true"]').forEach(el => el.removeAttribute('aria-invalid'));
    fields.forEach(el => el.setAttribute('aria-invalid', 'true'));

    if (!messages.length) {
      errorBox.classList.remove('visible');
      errorBox.textContent = '';
      return;
    }

    errorBox.textContent = messages.length === 1
      ? messages[0]
      : `A few things need fixing: ${messages.join(' ')}`;
    errorBox.classList.add('visible');
    errorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (fields[0]) fields[0].focus({ preventScroll: true });
  }

  function validate() {
    const messages = [];
    const fields = [];
    const need = (input, msg) => { messages.push(msg); fields.push(input); };

    if (!dateInput.value) need(dateInput, 'Pick a date for the party.');
    else if (dateInput.value < dateInput.min) need(dateInput, 'The party date needs to be tomorrow or later.');

    if (!form.locationAddress.value.trim()) need(form.locationAddress, 'Add the address or park name.');
    if (!form.parentName.value.trim()) need(form.parentName, 'Add your name.');

    const email = form.email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) need(form.email, 'Check your email address.');

    if (form.phone.value.replace(/\D/g, '').length < 7) need(form.phone, 'Add a phone number we can call or text.');

    return { messages, fields };
  }

  // ----- Submit -----
  form.addEventListener('submit', async e => {
    e.preventDefault();

    const { messages, fields } = validate();
    showErrors(messages, fields);
    if (messages.length) return;

    const payload = {
      packageId: form.querySelector('input[name="packageId"]:checked').value,
      eventDate: dateInput.value,
      eventTime: form.eventTime.value,
      locationAddress: form.locationAddress.value.trim(),
      childName: form.childName.value.trim(),
      childAge: form.childAge.value ? parseInt(form.childAge.value, 10) : null,
      estimatedKids: form.estimatedKids.value ? parseInt(form.estimatedKids.value, 10) : null,
      specialRequests: form.specialRequests.value.trim(),
      parentName: form.parentName.value.trim(),
      email: form.email.value.trim(),
      phone: form.phone.value.trim()
    };

    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending...';

    try {
      const res = await fetch('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const result = await res.json();

      if (res.ok && result.success) {
        showConfirmation(result.booking);
      } else {
        showErrors(result.errors || [result.message || 'Something went wrong. Please try again.'], []);
      }
    } catch (err) {
      console.error(err);
      showErrors(["We couldn't send your request. Please check your connection and try again."], []);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Send request';
    }
  });

  function showConfirmation(b) {
    document.getElementById('successParentName').textContent = b.parentName.split(' ')[0];
    document.getElementById('successPhone').textContent = b.phone;
    document.getElementById('successRefCode').textContent = b.id;
    document.getElementById('recapPackage').textContent = b.packageName;
    document.getElementById('recapDateTime').textContent = `${formatDate(b.eventDate)}, ${b.eventTime.toLowerCase()}`;
    document.getElementById('recapLocation').textContent = b.locationAddress;
    document.getElementById('recapTotal').textContent = `$${b.estimatedTotal}`;

    const notes = document.getElementById('recapSpecialRequests');
    notes.textContent = b.specialRequests || '';
    document.querySelectorAll('.recap-notes-row').forEach(el => {
      el.style.display = b.specialRequests ? '' : 'none';
    });

    form.style.display = 'none';
    confirmation.classList.add('active');
    confirmation.scrollIntoView({ behavior: 'smooth', block: 'start' });
    confirmation.focus({ preventScroll: true });
  }

  anotherBtn.addEventListener('click', () => {
    form.reset();
    showErrors([], []);
    updateTotal();
    confirmation.classList.remove('active');
    form.style.display = '';
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
});
