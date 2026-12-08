// What every invoice layout shares: the data, the figures and identifiers'
// typesetting, label/value rows, the totals and the payment QR code. A layout
// imports this module and decides only where things go and how they look.
#let data = json(bytes(sys.inputs.invoice))

#let due = if data.payment != none and data.payment.status == "due" { data.payment } else { none }
#let settled = if data.payment != none and data.payment.status == "settled" { data.payment } else { none }
#let vat-payer = data.vatLayout == "vat_payer"
#let quantities = data.quantityColumns == "shown"

// Invoice numbers keep proportional figures: a tabular hyphen is wide.
#let number-text(body) = text(number-width: "proportional", body)
#let prose(body) = text(number-width: "proportional", body)
// A date or an account number never breaks inside; identifiers keep
// proportional figures, which are narrower than tabular ones.
#let unbroken(value) = prose(value.replace(" ", "\u{a0}"))

// Items separated by a centred dot, broken into lines so a dot only ever sits
// between two items on one line, never at a line's start or end. An item
// keeps together; one wider than the line takes a line of its own and wraps
// inside. Every dot-separated run in a layout goes through here.
#let dot-joined(items, gap: 0.3em) = box(layout(size => {
  let separator = box[#h(gap)#sym.dot.c#h(gap)]
  let separator-width = measure(separator).width
  let rows = ()
  let row = ()
  let row-width = 0pt
  for item in items {
    let width = measure(box(item)).width
    if row.len() > 0 and row-width + separator-width + width <= size.width {
      row.push(item)
      row-width += separator-width + width
    } else {
      if row.len() > 0 { rows.push(row) }
      row = (item,)
      row-width = width
    }
  }
  if row.len() > 0 { rows.push(row) }
  rows.map(row => if row.len() == 1 { row.first() } else { row.map(box).join(separator) }).join(linebreak())
}))

// A party's name and address as one paragraph, so every line, the name's
// too, keeps the same leading.
#let address-lines(name, lines, name-style: name => name) = (
  ..if name != none { (name-style(name),) } else { () },
  ..lines,
).join(linebreak())

#let page-of = context [#data.labels.page #counter(page).get().first() #data.labels.pageOf #counter(page).final().first()]
#let document-name = if data.heading.number != none [#data.heading.title #number-text(data.heading.number)] else { none }
// From the second page on, a running line names the document.
#let running-header = context if here().page() > 1 {
  let parts = (data.sellerName, if document-name != none { document-name } else { data.heading.title }, data.buyer.name).filter(part => part != none)
  dot-joined(parts)
}

// Every label/value pair goes through here. Label and value hang from their
// first line's cap height, the smaller face dropped by the difference, so they
// share the first baseline however many lines either takes.
#let pair-rows(
  items,
  columns: (auto, 1fr),
  label-style: l => l,
  value-style: v => v,
  aligns: (start, start),
  row-gutter: 1.6mm,
  column-gutter: 3mm,
) = context {
  let drop = measure(value-style("H")).height - measure(label-style("H")).height
  grid(
    columns: columns,
    column-gutter: column-gutter,
    row-gutter: row-gutter,
    align: (aligns.at(0) + top, aligns.at(1) + top),
    ..items.map(f => (
      pad(top: calc.max(0pt, drop), label-style(f.label)),
      pad(top: calc.max(0pt, -drop), value-style(f.value)),
    )).flatten(),
  )
}

// The labels of the IDs and the payment details, so a layout can give them
// one column as wide as the widest and start their values on one line.
#let side-labels = (
  ..(data.seller, data.buyer).filter(p => p != none).map(p => p.ids.map(f => f.label)).flatten(),
  ..if due != none { due.details.map(f => f.label) } else { () },
  ..if settled != none and settled.variableSymbol != none { (settled.variableSymbol.label,) } else { () },
)
#let field-rows(items, label-style: l => l, row-gutter: 1.6mm) = context {
  let width = calc.max(0pt, ..side-labels.map(l => measure(label-style(l)).width))
  pair-rows(items, columns: (width, 1fr), label-style: label-style, value-style: unbroken, row-gutter: row-gutter)
}

// The seller's logo at most its print height tall and print width wide,
// whichever binds first: the size the stored image was rendered for.
#let logo() = if data.logo != none {
  context {
    let max-width = data.logo.maxWidthMm * 1mm
    let image-at-height = image(data.logo.path, format: data.logo.format, height: data.logo.heightMm * 1mm)
    if measure(image-at-height).width > max-width { image(data.logo.path, format: data.logo.format, width: max-width) } else { image-at-height }
  }
}

// The payment QR code, its printed mark `width` wide (its own size by
// default). The quiet zone lies outside the mark; the image sits in a block
// of the mark's size so the zone shifts nothing.
#let qr-code(qr, width: auto) = {
  let scale = if width == auto { 1 } else { width / (qr.visibleWidthMm * 1mm) }
  let q = qr.quietZoneMm * scale * 1mm
  let mark-width = qr.visibleWidthMm * scale * 1mm
  let mark-height = qr.visibleHeightMm * scale * 1mm
  block(width: mark-width, height: mark-height, place(top + left, dx: -q, dy: -q, block(
    width: mark-width + 2 * q,
    height: mark-height + 2 * q,
    image(bytes(qr.svg), format: "svg", width: mark-width + 2 * q),
  )))
}

// The totals from the first figure to the amount owed, then the notes that
// explain the rates. `field-label` styles column captions, `muted` the
// deductions and rate source, `figure` every amount.
#let totals(
  field-label: l => l,
  muted: black,
  figure: f => f,
  gross-label-style: t => text(weight: "semibold", size: 11pt, t),
  gross-value-style: t => text(weight: "bold", size: 13pt, t),
) = {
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
      ..pairs.map(r => (r.at(0), [], figure(r.at(1)))).flatten(),
      [], field-label(data.labels.net), field-label(data.labels.vat),
      // Each paid advance the invoice deducts, by the advance's number and
      // rate; the breakdown below is what remains after them.
      ..data.totals.deductions.map(d => (text(fill: muted, d.label), figure(d.net), figure(d.vat))).flatten(),
      ..data.totals.breakdown.map(b => (b.label, figure(b.net), figure(b.vat))).flatten(),
      // A single rate is its own sum; with none or several, a summed row follows.
      ..if data.totals.breakdown.len() != 1 {
        (data.labels.total, figure(data.totals.net), figure(data.totals.vat))
      } else { () },
    )
    // The VAT the law asks in the home currency, at the rate used.
    if data.totals.homeVat != none {
      let home = data.totals.homeVat
      v(2.5mm)
      pair-rows(
        (
          ..if home.breakdown.len() > 1 {
            home.breakdown.map(b => (label: [#data.labels.vatHome #sym.dash.en #b.label], value: figure(b.vat)))
          } else { () },
          (label: [#data.labels.vatHomeTotal (#unbroken(home.rate))], value: figure(home.total)),
        ),
        columns: (1fr, auto),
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
        ..pairs.map(r => (label: r.at(0), value: figure(r.at(1)))),
        ..data.totals.deductions.map(d => (label: d.label, value: figure(d.gross))),
      ),
      columns: (1fr, auto),
      aligns: (start, end),
      row-gutter: 2mm,
    )
    v(4mm, weak: true)
  }
  pair-rows(
    ((label: data.totals.grossLabel, value: data.totals.gross),),
    columns: (1fr, auto),
    label-style: gross-label-style,
    value-style: gross-value-style,
    aligns: (start, end),
  )
  if data.legalNotes.len() > 0 {
    v(3mm)
    set text(size: 7.5pt, fill: muted)
    data.legalNotes.map(note => if note.mark != none [#super(str(note.mark))#h(2pt)#prose(note.text)] else { prose(note.text) }).join(linebreak())
  }
}

// The page footer: the standing notes (register entry and the like) with the
// page line. The bottom margin grows to hold it, so no note runs off the
// sheet; notes too long to repeat on every page print once after the
// document instead, and the footer keeps only the page line.
#let fitted-footer(width: none, bottom: none, muted: none, max-height: 40mm, footer, body) = context {
  let full = footer(data.footerNotes)
  let height = measure(width: width, full).height
  if data.footerNotes == none or height <= max-height {
    set page(footer: full, margin: (bottom: calc.max(bottom, height + 12mm)))
    body
  } else {
    set page(footer: footer(none))
    body
    v(6mm, weak: true)
    block(width: 100%, text(size: 7.5pt, fill: muted, prose(data.footerNotes)))
  }
}
