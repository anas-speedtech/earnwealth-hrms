/**
 * PDF Payslip Generator
 *
 * Generates a payslip matching the organisation's salary-slip template:
 * logo + period header, an employee-info grid, Earnings/Deductions tables
 * side by side, totals, a NETPAY line and the PF/ESIC computation notes.
 *
 * Does NOT recalculate money — it renders the approved payroll snapshot plus
 * the reference-only employer contributions and the configured rule notes.
 */

const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');

const LOGO_CANDIDATES = [
  path.resolve(__dirname, '../assets/earnwealth-logo-banner.png'),
  path.resolve(__dirname, '../assets/earnwealth-logo.jpg'),
  path.resolve(__dirname, '../../../client/public/earnwealth-logo-banner.png'),
  path.resolve(__dirname, '../../../client/public/earnwealth-logo.jpg'),
  path.resolve(process.cwd(), 'src/assets/earnwealth-logo-banner.png'),
  path.resolve(process.cwd(), 'server/src/assets/earnwealth-logo-banner.png'),
];

const COMPANY_LEGAL_NAME = 'EarnWealth Solutions Pvt Ltd';
const COMPANY_ADDRESS_LINE1 = 'Office No-409, 4th Floor, C - Wing, KPCT Mall Fatima Nagar,';
const COMPANY_ADDRESS_LINE2 = 'Wanwadi Pune - 411040';
const COMPANY_NAME = 'EarnWealth';
const COMPANY_TAGLINE = 'Kamate Raho';
const CURRENCY_SYMBOL = 'Rs.';

const GRAY = '#555555';

function formatAmount2(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '0.00';
  return n.toFixed(2);
}

function formatCurrency(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return `${CURRENCY_SYMBOL} 0`;
  return num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

const MONTHS_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function numberToIndianWords(amount) {
  const n = Math.round(Math.abs(Number(amount) || 0));
  if (n === 0) return 'Zero Rupees Only';
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
    'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const twoDigits = (x) => (x < 20 ? ones[x] : `${tens[Math.floor(x / 10)]}${x % 10 ? ' ' + ones[x % 10] : ''}`);
  const threeDigits = (x) => {
    const h = Math.floor(x / 100);
    const rem = x % 100;
    return `${h ? ones[h] + ' Hundred' : ''}${h && rem ? ' ' : ''}${rem ? twoDigits(rem) : ''}`;
  };
  const crore = Math.floor(n / 10000000);
  const lakh = Math.floor((n % 10000000) / 100000);
  const thousand = Math.floor((n % 100000) / 1000);
  const rest = n % 1000;
  const parts = [];
  if (crore) parts.push(`${twoDigits(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (rest) parts.push(threeDigits(rest));
  return `Rupees ${parts.join(' ')} Only`;
}

/**
 * @param {Object} data — see module usage in payroll.service.getPayslipPDF
 */
function generatePayslipPDF({
  employeeCode,
  employeeName,
  department,
  designation,
  workLocation,
  month,
  year,
  earnings = [],
  deductions = [],
  employerContributions = [],
  workedDays,
  lopDays,
  dateOfJoining,
  uan,
  esicNumber,
  pan,
  bankName,
  accountNumber,
  notes,
  grossEarnings,
  totalDeductions,
  netPay,
  payslipGeneratedAt,
}) {
  const doc = new PDFDocument({ size: 'A4' });

  const margin = 36;
  const pageWidth = doc.page.width;
  const innerW = pageWidth - margin * 2;
  let y = margin;

  // ---- Header: EarnWealth logo on left + Legal Name & Pune Address on right ----
  const logoW = 135;
  const logoH = 50;
  const logoPath = LOGO_CANDIDATES.find((p) => fs.existsSync(p));
  if (logoPath) {
    try {
      doc.image(logoPath, margin, y, { fit: [logoW, logoH], align: 'left', valign: 'center' });
    } catch {
      doc.save();
      doc.rect(margin, y, logoW, logoH).lineWidth(0.75).strokeColor('#c00000').stroke();
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#c00000');
      doc.text(COMPANY_NAME.toUpperCase(), margin + 4, y + 12, { width: logoW - 8, align: 'center' });
      doc.restore();
    }
  } else {
    doc.save();
    doc.rect(margin, y, logoW, logoH).lineWidth(0.75).strokeColor('#c00000').stroke();
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#c00000');
    doc.text(COMPANY_NAME.toUpperCase(), margin + 4, y + 12, { width: logoW - 8, align: 'center' });
    doc.font('Helvetica-Oblique').fontSize(8).fillColor('#8a0000');
    doc.text(COMPANY_TAGLINE, margin + 4, y + 28, { width: logoW - 8, align: 'center' });
    doc.restore();
  }

  const addrX = margin + logoW + 18;
  const addrW = innerW - logoW - 18;
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#111111');
  doc.text(COMPANY_LEGAL_NAME, addrX, y + 2, { width: addrW });
  doc.font('Helvetica').fontSize(9.5).fillColor('#222222');
  doc.text(COMPANY_ADDRESS_LINE1, addrX, y + 20, { width: addrW });
  doc.text(COMPANY_ADDRESS_LINE2, addrX, y + 33, { width: addrW });

  y += logoH + 14;

  // ---- Payslip Title ----
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#111111');
  doc.text(`Payslip for ${MONTHS_SHORT[month - 1] || month}-${year}`, margin, y, {
    width: innerW,
    align: 'center',
  });
  y += 22;

  // ---- Boxed 2-column Employee Info Table ----
  const infoTop = y;
  const halfInfoW = innerW / 2;
  const leftLabelW = 92;
  const rightLabelW = 112;
  const infoRowH = 16;

  const infoLeft = [
    ['Employee Name', employeeName || '—'],
    ['Employee ID', employeeCode || '—'],
    ['Designation', designation || '—'],
    ['Department', department || '—'],
    ['Date of Joining', fmtDate(dateOfJoining)],
    ['ESI Number', esicNumber || 'N/A'],
    ['PAN', pan || '—'],
  ];
  const infoRight = [
    ['PF No', uan || '—'],
    ['UAN', uan || '—'],
    ['Work Location', workLocation || 'Pune'],
    ['LOP Days', lopDays != null ? Number(lopDays).toFixed(2) : '0.00'],
    ['Worked Days/Paid Days', workedDays != null ? Number(workedDays).toFixed(2) : '—'],
    ['Bank A/c No', accountNumber || '—'],
  ];

  const infoRowsCount = Math.max(infoLeft.length, infoRight.length);
  const infoBoxH = infoRowsCount * infoRowH + 10;

  doc.save();
  doc.rect(margin, infoTop, innerW, infoBoxH).lineWidth(1).strokeColor('#111111').stroke();
  doc.moveTo(margin + halfInfoW, infoTop).lineTo(margin + halfInfoW, infoTop + infoBoxH).lineWidth(0.75).strokeColor('#111111').stroke();
  doc.restore();

  infoLeft.forEach((pair, i) => {
    const rowY = infoTop + 6 + i * infoRowH;
    doc.font('Helvetica').fontSize(8.5).fillColor('#111111');
    doc.text(pair[0], margin + 6, rowY, { width: leftLabelW - 8 });
    doc.text(':', margin + leftLabelW - 2, rowY, { width: 8 });
    doc.text(pair[1], margin + leftLabelW + 8, rowY, { width: halfInfoW - leftLabelW - 14 });
  });
  infoRight.forEach((pair, i) => {
    const rowY = infoTop + 6 + i * infoRowH;
    const rx = margin + halfInfoW;
    doc.font('Helvetica').fontSize(8.5).fillColor('#111111');
    doc.text(pair[0], rx + 6, rowY, { width: rightLabelW - 8 });
    doc.text(':', rx + rightLabelW - 2, rowY, { width: 8 });
    doc.text(pair[1], rx + rightLabelW + 8, rowY, { width: halfInfoW - rightLabelW - 14 });
  });

  y = infoTop + infoBoxH + 12;

  // ---- Unified Boxed Earnings & Deductions Table ----
  const eRows = earnings.map((e) => ({ name: e.name, amount: num(e.amount) }));
  const dRows = deductions.map((d) => ({ name: d.name, amount: num(d.amount) }));
  const bodyRowsCount = Math.max(eRows.length, dRows.length, 1);

  const halfW = innerW / 2;
  const labelColW = halfW * 0.64;
  const amtColW = halfW - labelColW;
  const headerH = 20;
  const itemRowH = 16;
  const totalRowH = 18;
  const tableTop = y;
  const bodyH = bodyRowsCount * itemRowH + 6;
  const tableH = headerH + bodyH + totalRowH;

  // Header row
  doc.save();
  doc.rect(margin, tableTop, innerW, tableH).lineWidth(1).strokeColor('#111111').stroke();
  doc.moveTo(margin, tableTop + headerH).lineTo(margin + innerW, tableTop + headerH).lineWidth(0.75).strokeColor('#111111').stroke();
  doc.moveTo(margin, tableTop + headerH + bodyH).lineTo(margin + innerW, tableTop + headerH + bodyH).lineWidth(0.75).strokeColor('#111111').stroke();
  doc.moveTo(margin + halfW, tableTop).lineTo(margin + halfW, tableTop + tableH).lineWidth(0.75).strokeColor('#111111').stroke();
  doc.restore();

  doc.font('Helvetica-Bold').fontSize(9).fillColor('#111111');
  doc.text('Earnings', margin + 6, tableTop + 5, { width: labelColW - 8 });
  doc.text('Amount (Rs)', margin + labelColW, tableTop + 5, { width: amtColW - 8, align: 'right' });
  doc.text('Deductions', margin + halfW + 6, tableTop + 5, { width: labelColW - 8 });
  doc.text('Amount (Rs)', margin + halfW + labelColW, tableTop + 5, { width: amtColW - 8, align: 'right' });

  for (let i = 0; i < bodyRowsCount; i += 1) {
    const rowY = tableTop + headerH + 4 + i * itemRowH;
    const eItem = eRows[i];
    const dItem = dRows[i];
    doc.font('Helvetica').fontSize(8.5).fillColor('#111111');
    if (eItem) {
      doc.text(String(eItem.name || ''), margin + 6, rowY, { width: labelColW - 10 });
      doc.text(formatAmount2(eItem.amount), margin + labelColW, rowY, { width: amtColW - 8, align: 'right' });
    }
    if (dItem) {
      doc.text(String(dItem.name || ''), margin + halfW + 6, rowY, { width: labelColW - 10 });
      doc.text(formatAmount2(dItem.amount), margin + halfW + labelColW, rowY, { width: amtColW - 8, align: 'right' });
    }
  }

  // Totals row
  const totY = tableTop + headerH + bodyH + 4;
  doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#111111');
  doc.text(formatAmount2(grossEarnings), margin + labelColW, totY, { width: amtColW - 8, align: 'right' });
  doc.text(formatAmount2(totalDeductions), margin + halfW + labelColW, totY, { width: amtColW - 8, align: 'right' });

  // ---- Attached Net Pay Summary Box ----
  const summaryTop = tableTop + tableH;
  const summaryH = 58;
  doc.save();
  doc.rect(margin, summaryTop, innerW, summaryH).lineWidth(1).strokeColor('#111111').stroke();
  doc.restore();

  const sumLabelW = 108;
  const sumRows = [
    ['Net Pay', formatAmount2(netPay)],
    ['Amount in Words', numberToIndianWords(netPay)],
    ['Mode of Payment', bankName ? `Bank Transfer (${bankName})` : 'Bank Transfer'],
  ];
  sumRows.forEach((pair, i) => {
    const rowY = summaryTop + 7 + i * 16;
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#111111');
    doc.text(pair[0], margin + 6, rowY, { width: sumLabelW - 8 });
    doc.text(':', margin + sumLabelW - 2, rowY, { width: 8 });
    doc.font('Helvetica').fontSize(9).fillColor('#111111');
    doc.text(pair[1], margin + sumLabelW + 8, rowY, { width: innerW - sumLabelW - 16 });
  });

  y = summaryTop + summaryH + 16;

  // ---- Note ----
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#111111');
  doc.text('Note :', margin, y, { width: innerW });
  y += 13;
  doc.font('Helvetica').fontSize(8.5).fillColor('#222222');
  doc.text('" This payslip is computer generated, hence no signature is required"', margin, y, { width: innerW });

  // ---- Subtle generation stamp ----
  if (payslipGeneratedAt) {
    y += 8;
    doc.font('Helvetica').fontSize(7).fillColor('#888888');
    doc.text(`Generated ${fmtDate(payslipGeneratedAt)}`, margin, y, { width: innerW });
  }

  return new Promise((resolve) => {
    doc.end();
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function getPayslipFilename(employeeCode, month, year) {
  const safeCode = String(employeeCode || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `Payslip-${safeCode}-${String(month).padStart(2, '0')}-${year}.pdf`;
}

module.exports = { generatePayslipPDF, getPayslipFilename };
