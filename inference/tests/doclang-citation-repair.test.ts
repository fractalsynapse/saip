/** Local source-window repair of OCR-damaged DocLang identifiers (#567). */
import { describe, expect, it } from 'vitest'
import { repairDocLangCitationIdentifiers } from '../src/lib/doclang-citation-repair.js'

const xml = `<doclang version="0.11">
  <heading level="2">References</heading>
  <text>[20] D. Garg, A. Bard, Y. Qiu, C. R. Kharangate, and R. H. French. Machine learning algorithms to predict flow boiling pressure drop in mini/micro-channels based on universal consolidated data. International Journal of Heat and Mass Transfer, 178, 121607, 2021. (https://doi.org/10.1016/j.jihheatmasstransfer.2021.121607)</text>
  <text>[27] D. Tarlow, K. Swersky, R. S. Zemel, R. P. Adams, and B. J. Frey. Fast exact inference for recursive cardinality models. In UAI, pp. 824-833, 2012. https://proceedings.mlr.press/t10/ tarrow12a.html</text>
  <text>[30] E.W. Larsen and J.E. Morel. Advances in discrete-ordinates methodology. In Nuclear Computational Science. Springer, Dordrecht, 2010. https://doi.org/10.1007/978-90-481-3411-3_1</text>
</doclang>`

const sourceText = `20. D. Garg, A. Bard, Y. Qiu, C. R. Kharangate, and R. H. French. Machine learning algorithms to predict flow boiling pressure drop in mini/micro-channels based on universal consolidated data. International Journal of Heat and Mass Transfer, 178, 121607, 2021. (https://doi.org/10.1016/j.ijheatmasstransfer.2021.121607)
27. D. Tarlow, K. Swersky, R. S. Zemel, R. P. Adams, and B. J. Frey. Fast exact inference for recursive cardinality models. In UAI, pp. 824-833, 2012. https://proceedings.mlr.press/r10/ tarlow12a.html
30. E.W. Larsen and J.E. Morel. Advances in discrete-ordinates methodology. In Nuclear Computational Science. Springer, Dordrecht, 2010. https://doi.org/10.1007/978-90-4813411-3_1`

describe('local DocLang citation identifier repair', () => {
  it('repairs OCR-damaged DOIs and URLs from the matching source reference window', () => {
    const result = repairDocLangCitationIdentifiers(xml, sourceText)
    expect(result.changed).toBe(true)
    expect(result.repairs).toEqual(expect.arrayContaining([
      { from: 'doi:10.1016/j.jihheatmasstransfer.2021.121607', to: 'doi:10.1016/j.ijheatmasstransfer.2021.121607', distance: 2 },
      { from: 'url:https://proceedings.mlr.press/t10/tarrow12a.html', to: 'url:https://proceedings.mlr.press/r10/tarlow12a.html', distance: 2 },
    ]))
    expect(result.xml).toContain('10.1016/j.ijheatmasstransfer.2021.121607')
    expect(result.xml).toContain('https://proceedings.mlr.press/r10/tarlow12a.html')
    // A punctuation-only difference is a source-extraction artifact, not an OCR repair.
    expect(result.repairs.some((repair) => repair.from.includes('978-90-481-3411-3_1'))).toBe(false)
  })

  it('only applies the accepted repair subset', () => {
    const result = repairDocLangCitationIdentifiers(xml, sourceText, (repair) => repair.from.includes('jihheatmasstransfer'))
    expect(result.repairs).toHaveLength(1)
    expect(result.xml).toContain('10.1016/j.ijheatmasstransfer.2021.121607')
    expect(result.xml).toContain('https://proceedings.mlr.press/t10/ tarrow12a.html')
  })
})
