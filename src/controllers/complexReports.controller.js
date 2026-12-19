import { catchAsync } from '../utils/catchAsync.js';
import { getBusinessSummary, overdueReport, collectionsReport } from '../services/complex/complexReports.service.js';
import { buildOverdueWorkbook, buildCollectionsWorkbook, sendWorkbook } from '../utils/complexReportExcel.js';

const wantsExcel = (req) => req.query.format === 'xlsx';

/** The figures of the complex's home screen. */
export const getSummary = catchAsync(async (req, res) => {
  res.json({ success: true, data: await getBusinessSummary(req.user) });
});

/** The overdue debt by age: its data, or an Excel file with `?format=xlsx`. */
export const getOverdueReport = catchAsync(async (req, res) => {
  const report = await overdueReport(req.user);
  if (!wantsExcel(req)) return res.json({ success: true, data: report });
  return sendWorkbook(res, buildOverdueWorkbook(report), `Cartera vencida por edades ${report.asOf}`);
});

/** The payments of a range of days (`from`/`to`): its data, or an Excel file with `?format=xlsx`. */
export const getCollectionsReport = catchAsync(async (req, res) => {
  const report = await collectionsReport(req.user, req.query);
  if (!wantsExcel(req)) return res.json({ success: true, data: report });
  return sendWorkbook(res, buildCollectionsWorkbook(report), `Recaudo ${report.from} a ${report.to}`);
});
