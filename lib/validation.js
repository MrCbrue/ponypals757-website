'use strict';

const ALLOWED_STATUSES = new Set(['Pending', 'Confirmed', 'Completed', 'Cancelled']);
const EMAIL_RE = /^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]{2,}$/;

function sanitizeForLog(value) {
  return String(value ?? '').replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').slice(0, 120);
}

function isValidCalendarDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function trimmedString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function validateBookingPayload(body, pkgData) {
  const errors = [];
  const packages = Array.isArray(pkgData?.packages) ? pkgData.packages : [];
  const addOnsCatalog = Array.isArray(pkgData?.addOns) ? pkgData.addOns : [];

  const parentName = trimmedString(body.parentName);
  const email = trimmedString(body.email);
  const phone = trimmedString(body.phone);
  const eventDate = trimmedString(body.eventDate);
  const locationAddress = trimmedString(body.locationAddress);
  const packageId = trimmedString(body.packageId);

  if (!parentName) {
    errors.push('Full contact name is required');
  } else if (parentName.length > 120) {
    errors.push('Full contact name must be 120 characters or fewer');
  }

  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    errors.push('Valid email address is required');
  }

  if (!phone || phone.length > 40 || phone.replace(/\D/g, '').length < 7) {
    errors.push('Phone number is required');
  }

  if (!eventDate || !isValidCalendarDate(eventDate)) {
    errors.push('Valid party date (YYYY-MM-DD) is required');
  }

  if (!locationAddress) {
    errors.push('Party address or venue location is required');
  } else if (locationAddress.length > 300) {
    errors.push('Party address or venue location must be 300 characters or fewer');
  }

  const selectedPackage = packageId ? packages.find(p => p.id === packageId) : null;
  if (!selectedPackage) {
    errors.push('Please select a valid party package');
  }

  const childName = trimmedString(body.childName) || 'Birthday Star';
  if (childName.length > 100) {
    errors.push('Rider name must be 100 characters or fewer');
  }

  let childAge = null;
  if (body.childAge !== undefined && body.childAge !== null && body.childAge !== '') {
    const parsedAge = Number(body.childAge);
    if (!Number.isInteger(parsedAge) || parsedAge < 1 || parsedAge > 120) {
      errors.push('Rider age must be a whole number between 1 and 120');
    } else {
      childAge = parsedAge;
    }
  }

  let estimatedKids = 10;
  if (body.estimatedKids !== undefined && body.estimatedKids !== null && body.estimatedKids !== '') {
    const parsedKids = Number(body.estimatedKids);
    if (!Number.isInteger(parsedKids) || parsedKids < 1 || parsedKids > 500) {
      errors.push('Estimated riders must be a whole number between 1 and 500');
    } else {
      estimatedKids = parsedKids;
    }
  }

  const eventTime = trimmedString(body.eventTime) || 'Afternoon (1:00 PM - 3:00 PM)';
  if (eventTime.length > 100) {
    errors.push('Preferred time must be 100 characters or fewer');
  }

  const surfaceType = trimmedString(body.surfaceType);
  if (surfaceType.length > 100) {
    errors.push('Surface type must be 100 characters or fewer');
  }

  const partyTheme = trimmedString(body.partyTheme);
  if (partyTheme.length > 150) {
    errors.push('Party theme must be 150 characters or fewer');
  }

  const specialRequests = trimmedString(body.specialRequests);
  if (specialRequests.length > 2000) {
    errors.push('Special requests must be 2000 characters or fewer');
  }

  const selectedPonies = Array.isArray(body.selectedPonies)
    ? body.selectedPonies
        .filter(p => typeof p === 'string' && p.trim())
        .map(p => p.trim().slice(0, 80))
        .slice(0, 20)
    : [];

  const rawAddOns = Array.isArray(body.addOns) ? body.addOns : [];
  const addOnsList = [];
  let calculatedTotal = selectedPackage ? selectedPackage.price : 0;
  const seenAddOns = new Set();

  for (const addOnId of rawAddOns) {
    if (typeof addOnId !== 'string' || seenAddOns.has(addOnId)) continue;
    const match = addOnsCatalog.find(a => a.id === addOnId);
    if (match) {
      seenAddOns.add(addOnId);
      addOnsList.push(match.id);
      calculatedTotal += match.price;
    }
  }

  if (errors.length > 0) {
    return { errors, bookingData: null };
  }

  return {
    errors: [],
    bookingData: {
      parentName,
      email,
      phone,
      childName,
      childAge,
      eventDate,
      eventTime,
      locationAddress,
      surfaceType,
      estimatedKids,
      packageId: selectedPackage.id,
      packageName: selectedPackage.name,
      selectedPonies,
      addOns: addOnsList,
      partyTheme,
      specialRequests,
      status: 'Pending',
      estimatedTotal: calculatedTotal
    }
  };
}

function validatePatchPayload(body) {
  if (body.status !== undefined && !ALLOWED_STATUSES.has(body.status)) {
    return 'Invalid status value';
  }
  if (body.notes !== undefined && (typeof body.notes !== 'string' || body.notes.length > 2000)) {
    return 'Notes must be a string of 2000 characters or fewer';
  }
  return null;
}

module.exports = {
  ALLOWED_STATUSES,
  sanitizeForLog,
  isValidCalendarDate,
  validateBookingPayload,
  validatePatchPayload
};
