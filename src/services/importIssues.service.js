import crypto from 'crypto';
import ImportIssue, { ISSUE_KINDS } from '../models/ImportIssue.js';
import { couldBeSamePerson } from '../utils/personName.js';

const hash = (text) => crypto.createHash('sha1').update(String(text)).digest('hex');
// «Fila 12: …», as the importer writes its errors and warnings
const ROW_MESSAGE = /^fila (\d+): ([\s\S]+)$/i;

/**
 * Cédulas written with the names of two different people in the same file. The importer keeps one
 * buyer per cédula, with the last name, so this is only seen while reading the file.
 * `buyers`: [{ idNumber, name, row, lot, lotId, contractId }]. Returns the groups: [[buyer, …], …].
 */
export const sharedIdGroups = (buyers) => {
  const byId = new Map();
  for (const buyer of buyers) {
    if (!buyer.idNumber || !buyer.name || !buyer.contractId) continue;
    const list = byId.get(buyer.idNumber);
    if (list) list.push(buyer); else byId.set(buyer.idNumber, [buyer]);
  }
  return [...byId.values()].filter((group) => group.some((b) => !couldBeSamePerson(group[0].name, b.name)));
};

const sharedKey = (idNumber) => `${ISSUE_KINDS.SHARED_ID}:${hash(idNumber)}`;

const messageIssues = (kind, messages, rows, rowDataOf) => messages.map((text) => {
  const [, number, message] = text.match(ROW_MESSAGE) || [];
  const row = number ? Number(number) : undefined;
  const place = rows.get(row) || {};
  return {
    key: `${kind}::${place.lot || row || ''}:${hash(message || text)}`, kind, message: message || text, row, lot: place.lot, lotId: place.lotId,
    // A row in error is not in the project at all
    ...(rowDataOf && place.lot && { rowData: rowDataOf(row) }),
  };
});

/**
 * Keeps what an import left out or in doubt (ImportIssue). Importing a row again updates its issue, and
 * the open ones it no longer has are closed on their own; what someone already solved stays solved.
 * - `rows`: Map(row number → { lot, lotId }) of the portfolio sheet, every row read.
 * - `rowDataOf(row)`: its cells, to finish in Operix a row that did not get in.
 * - `special`: issues with their own kind ({ key, kind, message, … }); their message is not repeated.
 */
export const recordImportIssues = async ({ tenantId, companyId, file, errors, warnings, rows, rowDataOf, buyers = [], special = [] }) => {
  const own = new Set(special.map((i) => i.text));
  const groups = sharedIdGroups(buyers);
  const issues = [
    ...messageIssues(ISSUE_KINDS.ERROR, errors, rows, rowDataOf),
    ...messageIssues(ISSUE_KINDS.WARNING, warnings.filter((w) => !own.has(w)), rows),
    ...special.map(({ text: _text, ...issue }) => issue),
    ...groups.map((group) => ({
      key: sharedKey(group[0].idNumber),
      kind: ISSUE_KINDS.SHARED_ID,
      message: `La misma cédula está en las filas ${group.map((b) => b.row).join(', ')} con nombres distintos`,
      row: group[0].row,
      lot: group.map((b) => b.lot).join(', '),
      contracts: group.map(({ contractId, row, name }) => ({ contractId, row, name })),
    })),
  ];
  const byKey = new Map(issues.map((issue) => [issue.key, issue]));
  if (byKey.size) {
    await ImportIssue.bulkWrite([...byKey.values()].map((issue) => ({
      updateOne: {
        filter: { companyId, key: issue.key },
        update: { $set: { ...issue, tenantId, companyId, file }, $setOnInsert: { status: 'open' } },
        upsert: true,
      },
    })));
  }

  // Corrected in the file: rows read again without the issue, and cédulas that now have one name
  const lotIds = [...rows.values()].map((r) => r.lotId).filter(Boolean);
  const cleanIds = [...new Set(buyers.map((b) => b.idNumber).filter(Boolean))].map(sharedKey);
  await ImportIssue.updateMany(
    {
      companyId,
      status: 'open',
      key: { $nin: [...byKey.keys()] },
      $or: [{ lotId: { $in: lotIds }, kind: { $ne: ISSUE_KINDS.SHARED_ID } }, { key: { $in: cleanIds } }],
    },
    { $set: { status: 'resolved', note: `Ya no aparece al importar «${file}»`, resolvedAt: new Date() }, $unset: { rowData: 1 } },
  );
  return byKey.size;
};

/** The issues of the tab «Lotes por completar»: a cédula with two names is shown on its contracts instead. */
export const listedIssues = (companyId) => ({ companyId, kind: { $ne: ISSUE_KINDS.SHARED_ID }, sheet: null });

/** Solves an issue by hand. Returns it, or null when it was not open any more. */
export const resolveIssue = async ({ companyId, issueId, note, actor }) => ImportIssue.findOneAndUpdate(
  { _id: issueId, ...listedIssues(companyId), status: 'open' },
  { $set: { status: 'resolved', note, resolvedBy: actor, resolvedAt: new Date() }, $unset: { rowData: 1 } },
  { new: true },
).lean();
