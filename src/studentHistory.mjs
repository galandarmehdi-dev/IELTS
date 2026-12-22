// Which results belong to the signed-in student (their history page and dashboard).
//
// This used to ask Cloudflare KV and then Supabase about every result on the site, one at a time: about 1,700
// requests per page load, which drained the database's disk budget (22 Dec 2026). Now one query per table names
// the student's likely results, and only those are checked.

const text = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const lower = (value) => text(value).toLowerCase();

// Same result in Supabase ("+00:00") and in the sheet ("Z").
export function resultKey(row) {
  const submittedAt = text(row?.submittedAt || row?.submitted_at);
  const time = Date.parse(submittedAt);
  return [
    Number.isNaN(time) ? submittedAt : time,
    lower(row?.studentFullName || row?.student_full_name),
    lower(row?.examId || row?.exam_id),
  ].join("::");
}

// KV records are filed under the time as the browser sent it ("Z"); Supabase returns the same time as "+00:00".
export function withRecordTime(row) {
  const time = Date.parse(text(row?.submittedAt || row?.submitted_at));
  return Number.isNaN(time) ? row : { ...row, submittedAt: new Date(time).toISOString() };
}

const quoted = (value) => `"${text(value).replace(/["\\]/g, "\\$&")}"`;

// PostgREST filter: rows tied to this student, plus rows with no owner saved at all (only KV knows whose they are).
export function ownerFilter(emailColumns, email, profile) {
  const parts = emailColumns.map((column) => `${column}.eq.${quoted(email)}`);
  if (text(profile?.id)) parts.push(`student_profile_id.eq.${quoted(profile.id)}`);
  if (text(profile?.studentIdCode)) parts.push(`student_id_code.eq.${quoted(profile.studentIdCode)}`);
  const noOwner = [...emailColumns, "student_profile_id", "student_id_code"].map((column) => `${column}.is.null`);
  parts.push(`and(${noOwner.join(",")})`);
  return `(${parts.join(",")})`;
}

// The KV record written at submission decides when there is one; otherwise the email saved with the result does.
export function ownsResult({ record, savedEmail, email, profile, organizationId }) {
  if (record?.email) {
    const recordOrganizationId = lower(record.organizationId);
    if (organizationId && recordOrganizationId && recordOrganizationId !== lower(organizationId)) return false;
    if (lower(record.email) === lower(email)) return true;
    const sameProfile = text(record.studentProfileId) && text(record.studentProfileId) === text(profile?.id);
    const sameCode = text(record.studentIdCode) && text(record.studentIdCode) === text(profile?.studentIdCode);
    return Boolean(sameProfile || sameCode);
  }
  return Boolean(savedEmail) && lower(savedEmail) === lower(email);
}

/**
 * rows: every result summary. loadAttempts/loadRecovery(filter): the matching Supabase rows (they throw on failure).
 * readRecord(row): the KV ownership record of one result, or null.
 */
export async function selectOwnedResults({ rows, email, profile, organizationId, loadAttempts, loadRecovery, readRecord }) {
  if (!text(email)) return [];
  const [attempts, recovery] = await Promise.all([
    loadAttempts(ownerFilter(["user_email"], email, profile)),
    loadRecovery(ownerFilter(["login_email", "user_email"], email, profile)),
  ]);
  const savedEmails = new Map();
  for (const row of recovery) savedEmails.set(resultKey(row), "");
  for (const row of attempts) savedEmails.set(resultKey(row), text(row.user_email));

  const candidates = rows.filter(
    (row) =>
      savedEmails.has(resultKey(row)) ||
      (text(profile?.id) && text(row.studentProfileId) === text(profile.id)) ||
      (text(profile?.studentIdCode) && text(row.studentIdCode) === text(profile.studentIdCode))
  );
  const owned = await Promise.all(
    candidates.map(async (row) =>
      ownsResult({ record: await readRecord(row), savedEmail: savedEmails.get(resultKey(row)), email, profile, organizationId })
    )
  );
  // Browser time format, so the page can match these with its saved copies and open their details.
  return candidates.filter((_, index) => owned[index]).map(withRecordTime);
}
