// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
/**
 * A minimal .pptx with a real Office Math equation.
 *
 * Built from scratch — no template, no dependency on another test's output.
 * The point is the equation carrier: PowerPoint stores an equation as an
 * mc:AlternateContent whose Choice (Requires="a14") holds the EDITABLE
 * equation and whose Fallback holds a picture of it. A converter that
 * resolves mc the safe way (always Fallback) turns the equation into a
 * picture without saying so.
 *
 * So this deck carries three equations:
 *   1. a block equation (m:oMathPara) in an a14 carrier — the Choice must win
 *   2. an inline equation (m:oMath) in a sentence — the LaTeX must land inside
 *      the text, between the words
 *   3. an n-ary operator with limits — the structure must survive
 *
 * …and the Fallback of the first one carries the plain text "E2=mc2", so a
 * test can tell the two apart.
 */
import { writeZip } from '../../kernel/src/convert/zip.ts'

const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006'
const NS_A14 = 'http://schemas.microsoft.com/office/drawing/2010/main'
const NS_M = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'
const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types'

const xml = (s) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${s}`

/** E² = mc² — a superscript, a fraction and a sum with limits. */
const BLOCK_OMML = `
<m:oMathPara>
  <m:oMath>
    <m:sSup>
      <m:e><m:r><m:t>E</m:t></m:r></m:e>
      <m:sup><m:r><m:t>2</m:t></m:r></m:sup>
    </m:sSup>
    <m:r><m:t>=</m:t></m:r>
    <m:f>
      <m:num><m:r><m:t>mc</m:t></m:r></m:num>
      <m:den><m:r><m:t>2</m:t></m:r></m:den>
    </m:f>
    <m:r><m:t>=</m:t></m:r>
    <m:nary>
      <m:naryPr><m:chr m:val="∑"/><m:limLoc m:val="undOvr"/></m:naryPr>
      <m:sub><m:r><m:t>i=1</m:t></m:r></m:sub>
      <m:sup><m:r><m:t>n</m:t></m:r></m:sup>
      <m:e><m:r><m:t>i</m:t></m:r></m:e>
    </m:nary>
  </m:oMath>
</m:oMathPara>`

/** α ≤ β — inline, inside a Chinese sentence. */
const INLINE_OMML = `
<m:oMath>
  <m:r><m:t>α</m:t></m:r>
  <m:r><m:t>≤</m:t></m:r>
  <m:r><m:t>β</m:t></m:r>
</m:oMath>`

const SLIDE = xml(`<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">
<p:cSld>
  <p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>

    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="标题"/><p:cNvSpPr txBox="1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="838200" y="365125"/><a:ext cx="10515600" cy="1325563"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      <p:txBody>
        <a:bodyPr/><a:lstStyle/>
        <a:p><a:r><a:rPr lang="zh-CN" sz="3200" b="1"/><a:t>公式导入验收</a:t></a:r></a:p>
      </p:txBody>
    </p:sp>

    <mc:AlternateContent xmlns:mc="${NS_MC}">
      <mc:Choice xmlns:a14="${NS_A14}" Requires="a14">
        <p:sp>
          <p:nvSpPr><p:cNvPr id="900" name="公式 1"/><p:cNvSpPr txBox="1"><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>
          <p:spPr>
            <a:xfrm><a:off x="838200" y="2286000"/><a:ext cx="4572000" cy="914400"/></a:xfrm>
            <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
            <a:noFill/><a:ln><a:noFill/></a:ln>
          </p:spPr>
          <p:txBody>
            <a:bodyPr lIns="0" tIns="0" rIns="0" bIns="0" wrap="none" anchor="ctr"><a:normAutofit/></a:bodyPr>
            <a:lstStyle/>
            <a:p><a:pPr algn="ctr"/><a14:m xmlns:m="${NS_M}">${BLOCK_OMML}</a14:m></a:p>
          </p:txBody>
        </p:sp>
      </mc:Choice>
      <mc:Fallback>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="901" name="公式 1"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
          <p:spPr>
            <a:xfrm><a:off x="838200" y="2286000"/><a:ext cx="4572000" cy="914400"/></a:xfrm>
            <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
            <a:noFill/><a:ln><a:noFill/></a:ln>
          </p:spPr>
          <p:txBody>
            <a:bodyPr/><a:lstStyle/>
            <a:p><a:r><a:t>E2=mc2</a:t></a:r></a:p>
          </p:txBody>
        </p:sp>
      </mc:Fallback>
    </mc:AlternateContent>

    <p:sp>
      <p:nvSpPr><p:cNvPr id="3" name="正文"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="838200" y="3429000"/><a:ext cx="10515600" cy="1143000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      <p:txBody>
        <a:bodyPr/><a:lstStyle/>
        <a:p>
          <a:r><a:rPr lang="zh-CN" sz="2400"/><a:t>当 </a:t></a:r>
          <m:oMath xmlns:m="${NS_M}">${INLINE_OMML}</m:oMath>
          <a:r><a:rPr lang="zh-CN" sz="2400"/><a:t> 时成立</a:t></a:r>
        </a:p>
      </p:txBody>
    </p:sp>

    <!-- The same equation, wrapped in mc:AlternateContent INSIDE the
         paragraph. Some producers write it this way, and the Fallback branch
         carries a plain-text approximation of the formula — which must lose
         to the Choice, or the equation degrades to text. -->
    <p:sp>
      <p:nvSpPr><p:cNvPr id="4" name="公式 2"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
      <p:spPr><a:xfrm><a:off x="838200" y="4572000"/><a:ext cx="4572000" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
      <p:txBody>
        <a:bodyPr/><a:lstStyle/>
        <a:p>
          <mc:AlternateContent xmlns:mc="${NS_MC}">
            <mc:Choice xmlns:a14="${NS_A14}" Requires="a14">
              <a14:m xmlns:m="${NS_M}">${BLOCK_OMML}</a14:m>
            </mc:Choice>
            <mc:Fallback>
              <a:r><a:t>E2=mc2</a:t></a:r>
            </mc:Fallback>
          </mc:AlternateContent>
        </a:p>
      </p:txBody>
    </p:sp>
  </p:spTree>
</p:cSld>
<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`)

const LAYOUT = xml(`<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" type="blank" preserve="1">
<p:cSld name="空白"><p:spTree>
  <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
  <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
</p:spTree></p:cSld>
<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`)

const MASTER = xml(`<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">
<p:cSld><p:spTree>
  <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
  <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
</p:spTree></p:cSld>
<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`)

const THEME = xml(`<a:theme xmlns:a="${NS_A}" name="WizDeck">
<a:themeElements>
<a:clrScheme name="WizDeck">
  <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
  <a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
  <a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
  <a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
  <a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>
  <a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
</a:clrScheme>
<a:fontScheme name="WizDeck">
  <a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface="等线"/><a:cs typeface=""/></a:majorFont>
  <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="等线"/><a:cs typeface=""/></a:minorFont>
</a:fontScheme>
<a:fmtScheme name="WizDeck">
  <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
  <a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
  <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
  <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
</a:fmtScheme>
</a:themeElements>
</a:theme>`)

const CONTENT_TYPES = xml(`<Types xmlns="${NS_CT}">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
</Types>`)

const ROOT_RELS = xml(`<Relationships xmlns="${NS_REL}">
<Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`)

const PRES_RELS = xml(`<Relationships xmlns="${NS_REL}">
<Relationship Id="rId1" Type="${NS_R}/slideMaster" Target="slideMasters/slideMaster1.xml"/>
<Relationship Id="rId2" Type="${NS_R}/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId3" Type="${NS_R}/theme" Target="theme/theme1.xml"/>
</Relationships>`)

const SLIDE_RELS = xml(`<Relationships xmlns="${NS_REL}">
<Relationship Id="rId1" Type="${NS_R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`)

const LAYOUT_RELS = xml(`<Relationships xmlns="${NS_REL}">
<Relationship Id="rId1" Type="${NS_R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`)

const MASTER_RELS = xml(`<Relationships xmlns="${NS_REL}">
<Relationship Id="rId1" Type="${NS_R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
<Relationship Id="rId2" Type="${NS_R}/theme" Target="../theme/theme1.xml"/>
</Relationships>`)

const PRESENTATION = xml(`<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" saveSubsetFonts="1">
<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
<p:sldSz cx="12192000" cy="6858000"/>
<p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`)

const enc = (s) => new TextEncoder().encode(s)

/** The whole package as bytes. */
export async function buildFormulaDeck() {
  const entries = [
    { name: '[Content_Types].xml', data: enc(CONTENT_TYPES) },
    { name: '_rels/.rels', data: enc(ROOT_RELS) },
    { name: 'ppt/presentation.xml', data: enc(PRESENTATION) },
    { name: 'ppt/_rels/presentation.xml.rels', data: enc(PRES_RELS) },
    { name: 'ppt/slides/slide1.xml', data: enc(SLIDE) },
    { name: 'ppt/slides/_rels/slide1.xml.rels', data: enc(SLIDE_RELS) },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: enc(LAYOUT) },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: enc(LAYOUT_RELS) },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: enc(MASTER) },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: enc(MASTER_RELS) },
    { name: 'ppt/theme/theme1.xml', data: enc(THEME) },
  ]
  return writeZip(entries)
}

/** The LaTeX the three equations must come out as. */
export const EXPECTED = {
  block: 'E^2=\\frac{mc}{2}=\\sum_{i=1}^ni',
  inline: '\\alpha\\le\\beta',
}
