"""Export SE-04 PDFs and an optional offline source archive.

Run from any directory with Python 3 and `markdown`, `beautifulsoup4`, `reportlab`.
The Markdown and repository source remain canonical. This does not publish anything.
"""
import argparse
import os
import re
from pathlib import Path
from xml.sax.saxutils import escape, quoteattr
from zipfile import ZIP_DEFLATED, ZipFile

from bs4 import BeautifulSoup, NavigableString
from markdown import markdown
from reportlab.graphics.shapes import Drawing, Line, Rect, String
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import LongTable, PageBreak, Paragraph, Preformatted, SimpleDocTemplate, TableStyle

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / 'docs'
INK = colors.HexColor('#15263a')
BLUE = colors.HexColor('#204f7b')
MUTED = colors.HexColor('#4c5e70')
LINE = colors.HexColor('#c7d3df')
PALE = colors.HexColor('#edf4f9')
WIDTH = A4[0] - 88  # Page margins plus the two ReportLab frame paddings.


def configure_fonts():
    windows = Path(os.environ.get('WINDIR', 'C:/Windows')) / 'Fonts'
    linux = Path('/usr/share/fonts/truetype/dejavu')
    names = [('Body', 'arial.ttf', 'DejaVuSans.ttf'), ('BodyBold', 'arialbd.ttf', 'DejaVuSans-Bold.ttf'),
             ('BodyItalic', 'ariali.ttf', 'DejaVuSans-Oblique.ttf'), ('BodyBoldItalic', 'arialbi.ttf', 'DejaVuSans-BoldOblique.ttf'),
             ('Mono', 'consola.ttf', 'DejaVuSansMono.ttf')]
    for family, win, other in names:
        path = windows / win if (windows / win).exists() else linux / other
        pdfmetrics.registerFont(TTFont(family, str(path)))
    pdfmetrics.registerFontFamily('Body', normal='Body', bold='BodyBold', italic='BodyItalic', boldItalic='BodyBoldItalic')


def styles():
    base = ParagraphStyle('body', fontName='Body', fontSize=10, leading=14, textColor=INK, spaceAfter=7)
    style = {'p': base, 'cell': ParagraphStyle('cell', parent=base, fontSize=8.5, leading=11.3, spaceAfter=0),
             'quote': ParagraphStyle('quote', parent=base, leftIndent=13, textColor=BLUE),
             'list': ParagraphStyle('list', parent=base, leftIndent=15, bulletIndent=2, spaceAfter=4),
             'code': ParagraphStyle('code', fontName='Mono', fontSize=7.6, leading=10, leftIndent=7,
                                    textColor=INK, backColor=PALE, spaceBefore=3, spaceAfter=8),
             'caption': ParagraphStyle('caption', parent=base, alignment=TA_CENTER, textColor=MUTED)}
    for i, size in enumerate((26, 18, 13.5, 11.5, 10.5, 10), 1):
        style[f'h{i}'] = ParagraphStyle(f'h{i}', parent=base, fontName='BodyBold', fontSize=size,
                                        leading=size * 1.22, textColor=BLUE, spaceBefore=12 if i > 1 else 1,
                                        spaceAfter=7, keepWithNext=True)
    return style


def inline(node):
    if isinstance(node, NavigableString):
        return escape(str(node))
    start = ''.join(inline(child) for child in node.children)
    if node.name in ('strong', 'b'):
        return f'<b>{start}</b>'
    if node.name in ('em', 'i'):
        return f'<i>{start}</i>'
    if node.name == 'code':
        return f'<font name="Mono">{start}</font>'
    if node.name == 'br':
        return '<br />'
    if node.name == 'a' and node.get('href', '').startswith(('http://', 'https://')):
        return f'<link href={quoteattr(node["href"])} color="#204f7b">{start}</link>'
    return start


def er_diagram():
    drawing = Drawing(WIDTH, 212)
    boxes = {'User': (12, 155), 'Technician': (187, 155), 'Shift': (364, 155),
             'Skill': (12, 87), 'ScheduleAssignment': (187, 87),
             'WorkOrder': (187, 18), 'ScheduleEvent': (364, 18)}
    links = [('User', 'Technician', '0..1 to 0..1'), ('Technician', 'Shift', '1 to many'),
             ('Technician', 'Skill', 'many to many'), ('Technician', 'ScheduleAssignment', '1 to many'),
             ('Skill', 'WorkOrder', 'many to many'), ('ScheduleAssignment', 'WorkOrder', 'many to 1'),
             ('WorkOrder', 'ScheduleEvent', '1 to many')]
    for start, end, label in links:
        x, y = boxes[start]
        u, v = boxes[end]
        if x == u:
            edge = (x + 69, y, u + 69, v + 28)
            label_coord = (x + 75, (y + v + 28) / 2 - 3)
        elif y == v:
            lo, hi = sorted((x, u))
            edge = (lo + 138, y + 14, hi, y + 14)
            label_coord = ((lo + 138 + hi) / 2 - 16, y + 20)
        else:
            edge = (x + (0 if x > u else 138), y + 14, u + (0 if u > x else 138), v + 14)
            label_coord = ((edge[0] + edge[2]) / 2 - 31, (edge[1] + edge[3]) / 2 + (-4 if y < 100 else 5))
        drawing.add(Line(*edge, strokeColor=BLUE, strokeWidth=1))
        drawing.add(String(*label_coord, label, fontName='Body', fontSize=7, fillColor=MUTED))
    for label, (x, y) in boxes.items():
        drawing.add(Rect(x, y, 138, 28, fillColor=PALE, strokeColor=LINE, rx=3, ry=3))
        drawing.add(String(x + 69, y + 10, label, textAnchor='middle', fontName='BodyBold', fontSize=10, fillColor=BLUE))
    return drawing


def flowables(text, style):
    html = markdown(text, extensions=['extra', 'sane_lists'])
    for node in BeautifulSoup(html, 'html.parser').find_all(recursive=False):
        name = node.name
        if name in ('p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'):
            paragraph = Paragraph(inline(node), style[name])
            if name in ('h1', 'h2', 'h3'):
                paragraph.outline = (int(name[1]) - 1, node.get_text())
            yield paragraph
        elif name == 'blockquote':
            for part in node.find_all('p'):
                yield Paragraph(inline(part), style['quote'])
        elif name in ('ol', 'ul'):
            start = int(node.get('start', 1))
            for i, item in enumerate(node.find_all('li', recursive=False), start):
                yield Paragraph(inline(item), style['list'], bulletText=f'{i}.' if name == 'ol' else '•')
        elif name == 'pre':
            code = node.find('code')
            if code and 'language-mermaid' in code.get('class', []):
                yield er_diagram()
                yield Paragraph('Entity relationships. See the model table for keys and the independent ID counter.', style['caption'])
            else:
                yield Preformatted(node.get_text().rstrip('\n'), style['code'], maxLineLength=106, splitChars=' ', newLineChars='  ')
        elif name == 'table':
            rows = [[Paragraph(inline(cell), style['cell']) for cell in row.find_all(['th', 'td'], recursive=False)]
                    for row in node.find_all('tr')]
            columns = len(rows[0])
            proportions = {2: (.32, .68), 3: (.29, .20, .51), 4: (.17, .34, .28, .21),
                           6: (.12, .16, .16, .18, .28, .10)}.get(columns, (1 / columns,) * columns)
            if columns == 6:
                proportions = (.14, .17, .18, .19, .22, .10)
            table = LongTable(rows, colWidths=[WIDTH * f for f in proportions], repeatRows=1, hAlign='LEFT', spaceAfter=10)
            table.setStyle(TableStyle([('VALIGN', (0, 0), (-1, -1), 'TOP'), ('BACKGROUND', (0, 0), (-1, 0), PALE),
                                       ('ROWBACKGROUNDS', (0, 1), (-1, -1), [colors.white, colors.HexColor('#f7f9fb')]),
                                       ('LINEBELOW', (0, 0), (-1, 0), .7, LINE), ('BOTTOMPADDING', (0, 0), (-1, -1), 6),
                                       ('TOPPADDING', (0, 0), (-1, -1), 6)]))
            yield table


class Handover(SimpleDocTemplate):
    def afterFlowable(self, flowable):
        if hasattr(flowable, 'outline'):
            depth, title = flowable.outline
            key = f'heading-{self.outline_count}'
            self.outline_count += 1
            self.canv.bookmarkPage(key)
            self.canv.addOutlineEntry(title, key, depth, closed=depth > 0)


def write_pdf(filename, title, files):
    def page(canvas, doc):
        canvas.setFillColor(MUTED)
        canvas.setFont('Body', 8)
        canvas.drawString(38, 29, f'SE-04  |  {title}')
        canvas.drawRightString(A4[0] - 38, 29, str(doc.page))
        canvas.setStrokeColor(LINE)
        canvas.line(38, 39, A4[0] - 38, 39)

    pdf = Handover(str(DOCS / filename), pagesize=A4, leftMargin=38, rightMargin=38, topMargin=37, bottomMargin=53,
                   title=title, subject='SE-04 Work Order Scheduling and Technician Capacity')
    pdf.outline_count = 0
    items = []
    for file in files:
        if items:
            items.append(PageBreak())
        items.extend(flowables((DOCS / file).read_text(encoding='utf-8'), styles()))
    pdf.build(items, onFirstPage=page, onLaterPages=page)


def verify_source():
    text = (DOCS / 'work-schedule.md').read_text(encoding='utf-8')
    listings = re.findall(r'^#### `([^`]+)`\n\n```[^\n]*\n([\s\S]*?)\n```', text, re.M)
    assert listings, 'Source appendix missing'
    for file, copy in listings:
        assert (ROOT / file).read_text(encoding='utf-8').removesuffix('\n') == copy, f'Appendix drift: {file}'
        section = text.split(f'#### Annotated: `{file}`\n\n')[1].split('\n#### ')[0].split('\n### ')[0]
        ranges = re.findall(r'^##### .* \(lines (\d+)[–-](\d+)\)\n\n[\s\S]*?\n\n```[^\n]*\n([\s\S]*?)\n```', section, re.M)
        assert '\n'.join(part for _, _, part in ranges) == copy, f'Annotated listing drift: {file}'
        line = 1
        for start, end, part in ranges:
            assert int(start) == line and int(end) - int(start) + 1 == len(part.split('\n')), f'Line range drift: {file}'
            line = int(end) + 1
    print(f'Verified {len(listings)} annotated and copyable source listings.')


def archive(path):
    root_files = ['.env.example', '.gitignore', 'README.md', 'compose.yaml', 'package.json', 'package-lock.json', 'tsconfig.json']
    web_files = ['web/package.json', 'web/package-lock.json', 'web/next.config.js', 'web/styles.css',
                 'web/api.js', 'web/board-status.mjs', 'web/order-list.mjs']
    sources = [ROOT / file for file in root_files + web_files]
    sources += [p for pattern in ('src/*.ts', 'test/*.cjs', 'test/*.mjs', 'prisma/*.prisma', 'prisma/*.cjs',
                                   'prisma/migrations/*/migration.sql', 'prisma/migrations/migration_lock.toml',
                                   'web/pages/*.js', 'web/components/*.js', 'docs/*.md', 'docs/SE-04-*.pdf', 'docs/export_submission.py')
                for p in ROOT.glob(pattern)]
    with ZipFile(path, 'w', ZIP_DEFLATED) as bundle:
        for source in sorted(set(sources)):
            bundle.write(source, source.relative_to(ROOT).as_posix())
    with ZipFile(path) as bundle:
        assert bundle.testzip() is None
        assert all(not {'node_modules', '.git', '.next', 'dist', '.env'}.intersection(Path(p).parts) for p in bundle.namelist())
        print(f'Verified archive: {len(bundle.namelist())} files; no .env, Git metadata or build/dependency directories.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', type=Path, help='Optional path for the offline source ZIP')
    args = parser.parse_args()
    verify_source()
    configure_fonts()
    write_pdf('SE-04-technical-handover.pdf', 'Technical handover', ['work-schedule.md'])
    write_pdf('SE-04-interview-and-evidence.pdf', 'Interview and evidence', ['interview-and-submission.md', 'se-04-evidence.md'])
    if args.archive:
        archive(args.archive)
