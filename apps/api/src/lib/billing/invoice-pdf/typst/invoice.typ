// Default invoice template. All data arrives as one JSON document in
// `sys.inputs.invoice` (see InvoiceTemplateData in data.ts) plus the input
// files it names; the template has no other file system or network access.
//
// Invoices are printed, filed and read by accountants: everything prints in
// black and white with no filled areas and four rules (header, table header,
// totals, footer). One vertical axis at half the text width carries the
// customer, the end metadata column, the totals and the QR code. Figures are
// tabular so amounts line up; free prose keeps proportional spacing.
#let data = json(bytes(sys.inputs.invoice))

#let ink = rgb(data.ink)
#let rule-color = rgb("#18181B")
#let muted = rgb("#52525B")
#let label-color = rgb("#71717A")
#let footer-rule = 0.4pt + rgb("#D4D4D8")

#let due = if data.payment != none and data.payment.status == "due" { data.payment } else { none }
#let vat-payer = data.vatLayout == "vat_payer"
#let quantities = data.quantityColumns == "shown"
// Invoice numbers keep proportional figures: Inter's tabular hyphen is wide.
#let number-text(body) = text(number-width: "proportional", body)
#let prose(body) = text(number-width: "proportional", body)

#set document(title: data.title)
#set text(
  font: ("Inter", "DejaVu Sans"),
  size: 9.5pt,
  lang: data.lang,
  dir: if data.dir == "rtl" { rtl } else { ltr },
  fill: ink,
  number-width: "tabular",
)
// About 1.35 em from baseline to baseline.
#set par(leading: 0.62em, spacing: 1em)
// Section and column captions: small capitals, tracked.
#let caption(body) = text(size: 7pt, weight: "medium", fill: label-color, tracking: 0.06em, upper(body))
// The name of one field beside or above its value.
#let field-label(body) = text(size: 7.5pt, fill: label-color, body)
#let label-gutter = 3mm

// Every label/value pair in the document goes through here. Label and value
// hang from their first line's cap height, the smaller face dropped by the
// difference, so they share the first baseline however many lines either
// takes.
#let pair-rows(
  items,
  columns: (auto, 1fr),
  label-style: field-label,
  value-style: v => v,
  aligns: (start, start),
  row-gutter: 1.6mm,
) = context {
  let drop = measure(value-style("H")).height - measure(label-style("H")).height
  grid(
    columns: columns,
    column-gutter: label-gutter,
    row-gutter: row-gutter,
    align: (aligns.at(0) + top, aligns.at(1) + top),
    ..items.map(f => (
      pad(top: calc.max(0pt, drop), label-style(f.label)),
      pad(top: calc.max(0pt, -drop), value-style(f.value)),
    )).flatten(),
  )
}

// A date or an account number never breaks inside; identifiers keep
// proportional figures, which are narrower than tabular ones.
#let unbroken(value) = prose(value.replace(" ", "\u{a0}"))

// One label column for the IDs and the payment details, as wide as their
// widest label, so their values start on one line.
#let side-labels = (
  ..(data.seller, data.buyer).filter(p => p != none).map(p => p.ids.map(f => f.label)).flatten(),
  ..if due != none { due.details.map(f => f.label) } else { () },
  ..if data.payment != none and data.payment.status == "settled" and data.payment.variableSymbol != none { (data.payment.variableSymbol.label,) } else { () },
)
#let field-rows(items, row-gutter: 1.6mm) = context {
  let width = calc.max(0pt, ..side-labels.map(l => measure(field-label(l)).width))
  pair-rows(items, columns: (width, 1fr), value-style: unbroken, row-gutter: row-gutter)
}

#let page-of = context [#data.labels.page #counter(page).get().first() #data.labels.pageOf #counter(page).final().first()]
#let document-name = if data.heading.number != none [#data.heading.title #number-text(data.heading.number)] else { none }

#set page(
  paper: "a4",
  margin: (x: 18mm, top: 18mm, bottom: 24mm),
  // From the second page on, a running line names the document.
  header: context if here().page() > 1 {
    set text(size: 7.5pt, fill: muted)
    let parts = (data.sellerName, if document-name != none { document-name } else { data.heading.title }, data.buyer.name).filter(part => part != none)
    parts.join[ #sym.dot.c ]
  },
  footer: {
    set text(size: 7.5pt, fill: muted)
    line(length: 100%, stroke: footer-rule)
    v(3mm, weak: true)
    grid(
      columns: (1fr, auto),
      column-gutter: 8mm,
      align: (start + bottom, end + bottom),
      // The register entry and other standing notes.
      if data.footerNotes != none { data.footerNotes },
      if document-name != none [#document-name #sym.dot.c #page-of] else { page-of },
    )
  },
)

// 1. Header: the seller's logo, or its name when there is none, on the start
// side; the title on the end side, on the logo's baseline.
#let title-line = text(size: 20pt, tracking: -0.015em, {
  text(weight: "medium", data.heading.title)
  if data.heading.number != none {
    h(0.3em)
    text(weight: "bold", number-text(data.heading.number))
  }
})
#let masthead = if data.logo != none {
  context {
    // At most 7.5 mm tall and 55 mm wide, whichever binds first.
    let logo = image(data.logo.path, format: data.logo.format, height: 7.5mm)
    if measure(logo).width > 55mm { image(data.logo.path, format: data.logo.format, width: 55mm) } else { logo }
  }
} else if data.sellerName != none {
  text(size: 11pt, weight: "semibold", data.sellerName)
}
#grid(
  columns: (1fr, auto),
  column-gutter: 16pt,
  row-gutter: 2mm,
  align: (start + bottom, end + bottom),
  masthead,
  title-line,
  ..if data.heading.kind != none { ([], caption(data.heading.kind)) } else { () },
)
#v(3.5mm, weak: true)
#line(length: 100%, stroke: 0.75pt + rule-color)

// 2. What is asked, as one quiet line in clear space. Account and symbol
// live in the payment block.
#v(8mm, weak: true)
#if due != none {
  let amount = text(size: 18pt, weight: "semibold", due.amountDue.value)
  if due.dueDate != none {
    [#amount #h(0.4em) #text(size: 10pt, fill: muted, [#data.labels.dueBy #box(due.dueDate.value)])]
  } else {
    [#text(size: 10pt, fill: muted, due.amountDue.label) #h(0.4em) #amount]
  }
  v(8mm, weak: true)
} else if data.payment != none and data.payment.status == "settled" {
  text(size: 18pt, weight: "semibold", data.payment.statement)
  v(8mm, weak: true)
}

// 3. Parties either side of the axis; their ID rows share one grid row, below
// the taller address.
#let party-name(p) = if p != none {
  caption(p.heading)
  v(2mm, weak: true)
  if p.name != none { block(below: 1.5mm, text(size: 10.5pt, weight: "semibold", p.name)) }
  for line in p.address [#line \ ]
}
#let party-ids(p) = if p != none and (p.ids.len() > 0 or p.vatStatus != none) {
  if p.ids.len() > 0 { field-rows(p.ids) }
  // A seller outside VAT says so under its IDs; it may still hold a tax ID.
  if p.vatStatus != none {
    v(1.6mm, weak: true)
    text(weight: "medium", p.vatStatus)
  }
}
#grid(
  columns: (50%, 50%),
  row-gutter: 3mm,
  pad(right: 6mm, party-name(data.seller)), party-name(data.buyer),
  pad(right: 6mm, party-ids(data.seller)), party-ids(data.buyer),
)
#v(8mm, weak: true)

// 4. Metadata on quarters of the width, label above value, so the third
// cell meets the axis. Dates take one quarter; the reference takes the last
// one when it fits on one line there, else half the width from the axis.
#if data.dates.len() > 0 {
  layout(size => {
    let quarter = size.width / 4
    let cell(d) = pad(right: 3mm, stack(
      dir: ttb,
      spacing: 1.4mm,
      field-label(d.label),
      if d.wrap == "never" { unbroken(d.value) } else { prose(d.value) },
    ))
    let cells = ()
    let used = 0
    for d in data.dates {
      let col = calc.rem(used, 4)
      if d.wrap == "never" {
        cells.push(cell(d))
        used += 1
      } else if col <= 3 and measure(prose(d.value)).width <= quarter - 3mm and col == 3 {
        cells.push(cell(d))
        used += 1
      } else {
        // Half the width from the axis: on this row when it is free, else
        // on the next.
        let start = if col <= 2 { 2 } else { 6 }
        for _ in range(col, start) { cells.push([]) }
        cells.push(grid.cell(colspan: 2, cell(d)))
        used = start + 2
      }
    }
    grid(columns: (25%,) * 4, row-gutter: 4mm, ..cells)
  })
  v(8mm, weak: true)
}

// 5. The invoice's own words before its lines.
#if data.intro != none {
  par(prose(data.intro))
  v(5mm, weak: true)
}

// 6. Lines: one rule under the header row, which repeats on every page; the
// totals rule closes the table. Each figure column is as wide as its widest
// figure or header, so the description keeps the rest; a long header wraps
// rather than squeeze the description below half the width.
#let header-labels = (
  data.labels.description,
  ..if quantities { (data.labels.quantity, data.labels.unitPrice) } else { () },
  ..if vat-payer { (data.labels.vat + "\u{a0}%", data.labels.vat) } else { () },
  data.labels.total,
)
#let columns = header-labels.len()
#let line-cells(line) = (
  prose(line.description),
  ..if quantities {
    (
      if line.quantity != none { line.quantity } else { [] },
      if line.unitPrice != none { line.unitPrice } else { [] },
    )
  } else { () },
  ..if vat-payer {
    ([#line.vatRate#if line.noteMark != none { super(str(line.noteMark)) }], line.vat)
  } else { () },
  line.total,
)
#let rows = if data.lines.layout == "single" {
  data.lines.lines.map(line-cells).flatten()
} else {
  data.lines.groups.map(group => (
    table.cell(colspan: columns, inset: (top: 4mm, bottom: 1.5mm, x: 0pt), caption(group.workspaceName)),
    ..group.lines.map(line-cells).flatten(),
    table.cell(colspan: if vat-payer { columns - 2 } else { columns - 1 }, align: end, text(fill: muted, data.labels.total)),
    ..if vat-payer { (text(weight: "semibold", group.vat),) } else { () },
    text(weight: "semibold", group.total),
  )).flatten()
}
#{
  set text(size: 9pt)
  context {
    let entries = if data.lines.layout == "single" { data.lines.lines.map(line-cells) } else {
      data.lines.groups.map(group => (
        ..group.lines.map(line-cells),
        // A matter's subtotal sits in the last columns.
        (..range(columns - if vat-payer { 2 } else { 1 }).map(_ => []),
          ..if vat-payer { (text(weight: "semibold", group.vat),) } else { () },
          text(weight: "semibold", group.total)),
      )).flatten().chunks(columns)
    }
    let figure-width(x, headers) = calc.max(
      ..headers(header-labels.at(x)).map(header => measure(caption(header)).width),
      ..entries.map(cells => measure(cells.at(x)).width),
    ) + if x == columns - 1 { 3mm } else { 6mm }
    let widths-by(headers) = range(1, columns).map(x => figure-width(x, headers))
    layout(size => table(
      // Headers on one line while the figures leave the description half
      // the width; otherwise they wrap between words.
      columns: (1fr, ..{
        let whole = widths-by(header => (header,))
        if whole.sum() <= size.width / 2 { whole } else { widths-by(header => header.split(" ")) }
      }),
      // 6 mm between columns; the outer edges sit on the margins, so the last
      // column shares its right edge with the totals.
      inset: (x, y) => (
        left: if x == 0 { 0pt } else { 3mm },
        right: if x == columns - 1 { 0pt } else { 3mm },
        y: 1.5mm,
      ),
      stroke: (x, y) => if y == 0 { (bottom: 0.75pt + rule-color) } else { none },
      align: (x, y) => if x == 0 { start + top } else { end + top },
      table.header(repeat: true, ..header-labels.map(caption)),
      ..rows,
    ))
  }
}

// 7. Totals from the axis to the margin.
#v(5mm)
#block(breakable: false, grid(columns: (50%, 50%), [], {
  line(length: 100%, stroke: 1pt + rule-color)
  v(3mm, weak: true)
  let pairs = ()
  // Fees and expenses before VAT, when the document bills both.
  if data.totals.feeSplit != none {
    pairs.push((data.totals.feeSplit.fees.label, data.totals.feeSplit.fees.value))
    pairs.push((data.totals.feeSplit.expenses.label, data.totals.feeSplit.expenses.value))
  }
  if vat-payer {
    grid(
      columns: (1fr, auto, auto),
      column-gutter: 6mm,
      row-gutter: 2mm,
      align: (start, end, end),
      ..pairs.map(r => (r.at(0), [], r.at(1))).flatten(),
      [], field-label(data.labels.net), field-label(data.labels.vat),
      // Each paid advance the invoice deducts, by the advance's number and
      // rate; the breakdown below is what remains after them.
      ..data.totals.deductions.map(d => (text(fill: muted, d.label), d.net, d.vat)).flatten(),
      ..data.totals.breakdown.map(b => (b.label, b.net, b.vat)).flatten(),
      // A single rate is its own sum; with none or several, a summed row follows.
      ..if data.totals.breakdown.len() != 1 {
        (data.labels.total, data.totals.net, data.totals.vat)
      } else { () },
    )
    // The VAT the law asks in the home currency, at the rate used.
    if data.totals.homeVat != none {
      let home = data.totals.homeVat
      v(2.5mm)
      pair-rows(
        (
          ..if home.breakdown.len() > 1 {
            home.breakdown.map(b => (label: [#data.labels.vatHome #sym.dash.en #b.label], value: b.vat))
          } else { () },
          (label: [#data.labels.vatHomeTotal (#unbroken(home.rate))], value: home.total),
        ),
        columns: (1fr, auto),
        label-style: t => text(t),
        aligns: (start, end),
        row-gutter: 2mm,
      )
      v(1.2mm)
      text(size: 7.5pt, fill: muted)[#data.labels.rateSource: #home.source, #data.labels.rateDate: #box(home.date)]
    }
    v(4mm, weak: true)
  } else if pairs.len() + data.totals.deductions.len() > 0 {
    pair-rows(
      (
        ..pairs.map(r => (label: r.at(0), value: r.at(1))),
        ..data.totals.deductions.map(d => (label: d.label, value: d.gross)),
      ),
      columns: (1fr, auto),
      label-style: t => text(t),
      aligns: (start, end),
      row-gutter: 2mm,
    )
    v(4mm, weak: true)
  }
  pair-rows(
    ((label: data.totals.grossLabel, value: data.totals.gross),),
    columns: (1fr, auto),
    label-style: t => text(weight: "semibold", size: 11pt, t),
    value-style: t => text(weight: "bold", size: 13pt, t),
    aligns: (start, end),
  )
  if data.legalNotes.len() > 0 {
    v(3mm)
    set text(size: 7.5pt, fill: muted)
    data.legalNotes.map(note => if note.mark != none [#super(str(note.mark))#h(2pt)#prose(note.text)] else { prose(note.text) }).join(linebreak())
  }
}))

// 8. Payment, at the foot of the last page like a remittance slip: details on
// the start side, the QR code from the axis with its caption below it.
#if due != none {
  let p = due
  place(bottom, float: true, clearance: 10mm, block(width: 100%, breakable: false, {
    caption(data.labels.payment)
    v(3mm, weak: true)
    // The details keep the document's leading; the code's top edge meets the
    // first row's cap height.
    let details = field-rows(p.details, row-gutter: 1.6mm)
    // The details stop short of the code's quiet zone.
    let clear = if p.qr != none { p.qr.quietZoneMm * 1mm + 1mm } else { 0mm }
    grid(
      columns: (50%, 50%),
      // Top edges are cap heights, so the code's top meets the first row's
      // capitals; the bottom placement would otherwise sink the shorter side.
      align: top,
      pad(right: calc.max(4mm, clear), details),
      if p.qr != none {
        let q = p.qr.quietZoneMm * 1mm
        stack(
          dir: ttb,
          spacing: 1.5mm,
          block(width: p.qr.visibleWidthMm * 1mm, height: p.qr.visibleHeightMm * 1mm,
            // The quiet zone lies outside the frame; the image sits in a block of
            // its own size so the frame's height does not shift it.
            place(top + left, dx: -q, dy: -q, block(
              width: p.qr.visibleWidthMm * 1mm + 2 * q,
              height: p.qr.visibleHeightMm * 1mm + 2 * q,
              image(bytes(p.qr.svg), format: "svg", width: p.qr.visibleWidthMm * 1mm + 2 * q),
            ))),
          ..if p.qr.caption != none { (text(size: 7.5pt, fill: label-color, p.qr.caption),) } else { () },
        )
      },
    )
  }))
} else if data.payment != none and data.payment.status == "settled" and data.payment.variableSymbol != none {
  // A paid invoice keeps the symbol its payment was matched on.
  place(bottom, float: true, clearance: 10mm, block(width: 100%, breakable: false, {
    caption(data.labels.payment)
    v(3mm, weak: true)
    field-rows((data.payment.variableSymbol,))
  }))
}
