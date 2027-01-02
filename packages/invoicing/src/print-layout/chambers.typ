// The "chambers" invoice layout: a centred letterhead under a double rule,
// one serif face, and every section's name in a hanging column to the start
// side of one text axis. It prints the same data as clarity.typ, read
// through common.typ; amounts keep a tabular sans face so they line up.
#import "/common.typ": *

#let ink = rgb(data.ink)
#let muted = rgb("#57534E")
#let hairline = 0.4pt + rgb("#A8A29E")
#let serif = ("Source Serif 4", "DejaVu Sans")
#let sans = ("Inter", "DejaVu Sans")

#set document(title: data.title)
#set text(
  font: serif,
  size: 10pt,
  lang: data.lang,
  dir: if data.dir == "rtl" { rtl } else { ltr },
  fill: ink,
)
// About 1.4 from baseline to baseline.
#set par(leading: 0.72em, spacing: 0.9em)

// Section names and the document kind: spaced capitals, a size down. The
// face's own small capitals would share glyphs between cases, which a PDF's
// text layer cannot tell apart.
#let caption(body) = text(size: 0.82em, tracking: 0.08em, upper(body))
#let field-label(body) = text(fill: muted, body)
#let amount(body) = text(font: sans, size: 9.5pt, number-width: "tabular", body)
#let field-rows = field-rows.with(label-style: field-label)

// A section: its name in the hanging column, its body on the text axis.
#let label-width = 30mm
#let label-gap = 6mm
#let section(name, body) = grid(
  columns: (label-width, 1fr),
  column-gutter: label-gap,
  align: (start + top, start + top),
  text(fill: muted, caption(name)),
  body,
)

#set page(
  paper: "a4",
  margin: (x: 22mm, top: 18mm, bottom: 24mm),
  header: {
    set text(size: 7.5pt, fill: muted)
    align(center, running-header)
  },
)
#let content-width = 166mm
#show: fitted-footer.with(width: content-width, bottom: 24mm, muted: muted, notes => {
  set text(size: 7.5pt, fill: muted)
  line(length: 100%, stroke: hairline)
  v(2.5mm, weak: true)
  // The register entry and other standing notes, then the page.
  if notes != none {
    align(center, notes)
    v(1.5mm, weak: true)
  }
  align(center, if document-name != none { dot-joined((document-name, page-of)) } else { page-of })
})

// 1. Letterhead: the logo when there is one, then the seller's name; its address, IDs and VAT
// status on one line under it; a double rule.
#align(center, {
  if data.logo != none {
    logo()
  }
  if data.sellerName != none {
    if data.logo != none { v(3mm, weak: true) }
    text(size: if data.logo != none { 11pt } else { 16pt }, tracking: 0.02em, data.sellerName)
  }
  if data.seller != none {
    v(3mm, weak: true)
    let ids = data.seller.ids.map(f => [#f.label #field-value(f.value)])
    text(size: 8pt, fill: muted, dot-joined((..data.seller.address, ..ids)))
    if data.seller.vatStatus != none {
      linebreak()
      text(size: 8pt, fill: muted, data.seller.vatStatus)
    }
  }
})
#v(4mm, weak: true)
#line(length: 100%, stroke: 0.4pt + ink)
#v(0.8mm, weak: true)
#line(length: 100%, stroke: 0.4pt + ink)

// 2. Title and number, the document kind, then its dates, each label and
// value kept together, a dot only between two on one line.
#v(7mm, weak: true)
#align(center, {
  text(size: 15pt, {
    data.heading.title
    if data.heading.number != none {
      h(0.3em)
      title-number(content-width)
    }
  })
  if data.heading.kind != none {
    v(1.5mm, weak: true)
    text(size: 8.5pt, fill: muted, caption(data.heading.kind))
  }
  if data.dates.len() > 0 {
    v(2.5mm, weak: true)
    text(size: 9pt, dot-joined(gap: 0.6em, data.dates.map(d => {
      let value = metadata-value(d, width: content-width)
      [#text(fill: muted, d.label) #value]
    })))
  }
})
#v(10mm, weak: true)

// 3. The customer, as a letter is addressed.
#section(data.buyer.heading, {
  address-lines(data.buyer.name, data.buyer.address, name-style: name => text(weight: "semibold", name))
  if data.buyer.ids.len() > 0 {
    // A clear step from the address down to the IDs.
    v(2mm)
    text(size: 9pt, field-rows(data.buyer.ids))
  }
  if data.buyer.vatStatus != none {
    v(1.5mm, weak: true)
    text(size: 9pt, data.buyer.vatStatus)
  }
})
#v(7mm, weak: true)

// 4. The invoice's own words before its lines.
#if data.intro != none {
  section([], prose(data.intro))
  v(7mm, weak: true)
}

// 5. Lines as paragraphs: the description, then quantity, unit price and the
// line's VAT in a quieter line under it; the amount on the first baseline.
// The section's name repeats at the top of every page the lines run onto.
#let item-body(line) = {
  prose(line.description)
  let details = (
    ..if quantities and (line.quantity != none or line.unitPrice != none) {
      ((line.quantity, line.unitPrice).filter(part => part != none).join[ #sym.times ],)
    } else { () },
    ..if vat-payer {
      ([#data.labels.vat #line.vatRate#if line.noteMark != none { super(str(line.noteMark)) }: #line.vat],)
    } else { () },
  )
  if details.len() > 0 {
    linebreak()
    text(size: 8.5pt, fill: muted, dot-joined(details))
  }
}
// Rows on the text axis: the hanging column stays empty beside them.
#let axis-row(body) = ([], grid.cell(colspan: 2, body))
#let rule-row = axis-row(pad(y: 2.5mm, line(length: 100%, stroke: hairline)))
#let item-rows(lines) = lines.enumerate().map(((index, entry)) => (
  ..if index > 0 { rule-row } else { () },
  [], item-body(entry), amount(entry.total),
)).flatten()
#let group-rows(index, group) = (
  ..if index > 0 { axis-row(v(4mm)) } else { () },
  ..axis-row(pad(bottom: 2.5mm, text(size: 9pt, fill: muted, caption(group.workspaceName)))),
  ..item-rows(group.lines),
  ..rule-row,
  // The matter's share: its VAT, when charged, and its total.
  ..axis-row(align(end, text(fill: muted, {
    if vat-payer [#data.labels.vat #amount(group.vat) #h(1.2em)]
    [#data.labels.total #amount(text(fill: ink, weight: "semibold", group.total))]
  }))),
)
#grid(
  columns: (label-width, 1fr, auto),
  column-gutter: (label-gap, 8mm),
  align: (start + top, start + top, end + top),
  // The name takes no height, so it sits beside the first line on each page.
  grid.header(repeat: true, grid.cell(colspan: 3, place(top + start, text(fill: muted, caption(data.labels.description))))),
  ..if data.lines.layout == "single" {
    item-rows(data.lines.lines)
  } else {
    data.lines.groups.enumerate().map(((index, group)) => group-rows(index, group)).flatten()
  },
)
#v(8mm, weak: true)

// 6. Totals, the figures in the sans face that prints the lines' amounts.
#block(breakable: false, section(data.labels.total, {
  set text(size: 9.5pt)
  totals(
    field-label: field-label,
    muted: muted,
    figure: amount,
    // Dotted leaders carry the eye from the label to the amount.
    gross-label-style: t => [#text(size: 11pt, weight: "semibold", t)#h(2mm)#box(width: 1fr, text(fill: muted, repeat[.#h(1.2mm)]))],
    gross-value-style: t => text(font: sans, size: 13pt, weight: "bold", number-width: "tabular", t),
  )
}))

// 7. Payment, at the foot of the last page: what is due and by when, the
// details, and the QR code from the text axis's far side.
#if due != none {
  place(bottom, float: true, clearance: 10mm, block(width: 100%, breakable: false, section(data.labels.payment, {
    let qr-width = 24mm
    grid(
      columns: (1fr, if due.qr != none { qr-width } else { 0mm }),
      column-gutter: 8mm,
      align: (start + top, start + top),
      {
        let owed = text(weight: "semibold", amount(due.amountDue.value))
        if due.dueDate != none [#owed #data.labels.dueBy #unbroken(due.dueDate.value)] else [#due.amountDue.label #owed]
        let notice = due.at("missingBankDetailsNotice", default: none)
        if notice != none {
          v(2mm, weak: true)
          text(size: 8.5pt, fill: muted, notice)
        }
        if due.details.len() > 0 {
          v(2.5mm, weak: true)
          text(size: 9pt, field-rows(due.details))
        }
      },
      if due.qr != none {
        qr-code(due.qr, width: qr-width)
        if due.qr.caption != none {
          v(1.5mm, weak: true)
          align(center, text(size: 7.5pt, fill: muted, due.qr.caption))
        }
      },
    )
  })))
} else if settled != none {
  // A paid invoice says so, and keeps the symbol its payment was matched on.
  place(bottom, float: true, clearance: 10mm, block(width: 100%, breakable: false, section(data.labels.payment, {
    text(weight: "semibold", settled.statement)
    if settled.variableSymbol != none {
      v(2.5mm, weak: true)
      text(size: 9pt, field-rows((settled.variableSymbol,)))
    }
  })))
}
