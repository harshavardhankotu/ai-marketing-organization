import { SectorCode } from '@ai-marketing/shared';

export interface DealClassificationResult {
  category: string;
  sectorCode: SectorCode;
}

/**
 * Deterministic classifier mapping product/campaign text and raw category labels
 * to canonical storefront categories and commercial sector codes.
 */
export function classifyDealSectorAndCategory(
  text: string,
  rawCategory?: string,
  fallbackCategory: string = 'General'
): DealClassificationResult {
  const hay = `${text || ''} ${rawCategory || ''}`.toLowerCase();

  if (/\b(mycosiq|be\s*neude|neude|skeyndor|world\s+of\s+asaya|asaya|plum|dot\s*&\s*key|kama|swiss\s*beauty|mcaffeine|minimalist|serum|skincare|skin\s*care|niacinamide|alpha\s*arbutin|vitamin\s*c|kumkumadi|sunscreen|moisturizer|face\s*(?:wash|serum|cream)|cleanser|toner)\b/i.test(hay)) {
    return { category: 'Skincare & Beauty', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(bla\s*bli\s*blu|denver|perfumes?|fragrances?|eau\s*de\s*parfum|cologne|deodorants?|body\s*mist|attar|edp|edt)\b/i.test(hay)) {
    return { category: 'Fragrances & Perfumes', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(lotto\s*sport|lotto|footwear|sneaker|sneakers|running\s*shoe|shoes|sandal|sandals|slipper|slippers|loafer|loafers|boots)\b/i.test(hay)) {
    return { category: 'Footwear', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(my\s*designation|apparel|clothing|t-?shirt|shirt|hoodie|kurta|jeans|trousers|dress|jacket|sweatshirt)\b/i.test(hay)) {
    return { category: 'Apparel', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(superyou|protein|whey|creatine|multivitamin|supplement|nutrition|wellness|probiotic|omega|collagen|electrolyte)\b/i.test(hay)) {
    return { category: 'Nutrition & Wellness', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(dashcam|car\s*charger|car\s*vacuum|tyre\s*inflator|car\s*mount|car\s*tech|automotive)\b/i.test(hay)) {
    return { category: 'Car Tech & Accessories', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }
  if (/\b(earbud|earbuds|tws|airdopes|soundbar|speaker|headphone|headphones|smartwatch|smart\s*watch|\bwatch\b|boat|noise|fire-boltt|audio|wearable)\b/i.test(hay)) {
    return { category: 'Audio & Wearables', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }
  if (/\b(laptop|notebook|macbook|thinkpad|acer|aspire|swift|nitro|monitor|router|tablet|power\s*bank|powerbank|ssd|gaming\s*pc)\b/i.test(hay)) {
    return { category: 'Laptops & Tech', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }
  if (/\b(air\s*fryer|mixer|kettle|blender|purifier|cooler|kitchen|appliance|cookware|home\s*&\s*kitchen)\b/i.test(hay)) {
    return { category: 'Home & Kitchen', sectorCode: 'SECTOR_C_HOME_APPLIANCES' };
  }
  if (/\b(jewel|gold|silver|coin|bullion)\b/i.test(hay)) {
    return { category: 'Precious Metals', sectorCode: 'SECTOR_A_PRECIOUS_METALS' };
  }
  if (/\b(travel|flight|hotel|holiday|tour)\b/i.test(hay)) {
    return { category: 'Travel', sectorCode: 'SECTOR_D_TRAVEL' };
  }
  if (/\b(software|saas|hosting|cloud|dev|finance|fintech|bank|credit\s*card|demat|insurance|loan|invest|mutual\s*fund)\b/i.test(hay)) {
    return { category: 'Software & Finance', sectorCode: 'SECTOR_E_SOFTWARE' };
  }
  if (/\b(office|industrial|printer|barcode|label)\b/i.test(hay)) {
    return { category: 'Office & Industrial', sectorCode: 'SECTOR_F_OFFICE_INDUSTRIAL' };
  }
  if (/\b(clinic|dental|service|b2b)\b/i.test(hay)) {
    return { category: 'Local Services & B2B', sectorCode: 'SECTOR_H_LOCAL_SERVICES_B2B' };
  }
  if (/\b(lifestyle|fashion|fitness|groom|trimmer|shav|hair|cosmetic|beauty|personal)\b/i.test(hay)) {
    return { category: 'Lifestyle & Grooming', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(electronic|electronics|tech|gadget|bluetooth)\b/i.test(hay)) {
    return { category: 'Electronics', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }

  return {
    category: rawCategory && rawCategory.trim() ? rawCategory.trim() : fallbackCategory,
    sectorCode: 'SECTOR_B_ELECTRONICS'
  };
}
