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

  // Pass 1: Explicit product-type keywords always take precedence over brand-only hints.
  if (/\b(perfumes?|fragrances?|eau\s*de\s*parfum|eau\s*de\s*toilette|colognes?|deodorants?|body\s*mists?|attars?|edp|edt)\b/i.test(hay)) {
    return { category: 'Fragrances & Perfumes', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(serum|skincare|skin\s*care|niacinamide|alpha\s*arbutin|vitamin\s*c|kumkumadi|sunscreen|spf|moisturi[sz]er|face\s*(?:wash|serum|cream)|cleanser|toner)\b/i.test(hay)) {
    return { category: 'Skincare & Beauty', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(footwear|sneaker|sneakers|running\s*shoes?|shoes?|sandal|sandals|slipper|slippers|loafer|loafers|boots?|campus\s*shoes?)\b/i.test(hay)) {
    return { category: 'Footwear', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(apparel|clothing|t-?shirts?|tshirts?|shirts?|hoodies?|kurtas?|kurtis?|jeans|trousers|pants|baggy|dresses|jackets?|sweatshirts?|polos?|sassafras|maniac|dressfolk)\b/i.test(hay)) {
    return { category: 'Apparel', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(handbags?|clutches?|totes?|wallets?|purses?|backpacks?|luggage|lavieworld|lavie|oyela|skybags|caprese)\b/i.test(hay)) {
    return { category: 'Fashion', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(protein|whey|creatine|multivitamin|supplements?|nutrition|wellness|probiotic|omega|collagen|electrolyte)\b/i.test(hay)) {
    return { category: 'Nutrition & Wellness', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(dashcam|car\s*charger|car\s*vacuum|tyre\s*inflator|car\s*mount|car\s*tech|automotive)\b/i.test(hay)) {
    return { category: 'Car Tech & Accessories', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }
  if (/\b(?:gold|silver|diamond)\b.{0,30}\b(?:wrist\s*)?watch(?:es)?\b|\b(?:wrist\s*)?watch(?:es)?\b.{0,30}\b(?:gold|silver|diamond)\b/i.test(hay)) {
    return { category: 'Jewellery', sectorCode: 'SECTOR_A_PRECIOUS_METALS' };
  }
  if (/\b(earbud|earbuds|tws|airdopes|soundbar|speaker|headphones?|smart\s*watch(?:es)?|fitness\s*trackers?|activity\s*trackers?|wearables?|audio)\b/i.test(hay)) {
    return { category: 'Audio & Wearables', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }
  if (/\b(?:wrist\s*)?watch(?:es)?\b/i.test(hay)) {
    return { category: 'Fashion', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(laptop|notebook|macbook|thinkpad|monitor|router|tablet|power\s*bank|powerbank|ssd|gaming\s*pc)\b/i.test(hay)) {
    return { category: 'Laptops & Tech', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }
  if (/\b(air\s*fryer|mixer|kettle|blender|purifier|cooler|kitchen|appliance|cookware|home\s*&\s*kitchen)\b/i.test(hay)) {
    return { category: 'Home & Kitchen', sectorCode: 'SECTOR_C_HOME_APPLIANCES' };
  }
  if (/\b(precious\s*metals?|jewel(?:ry|lery)?|gold|silver|coin|bullion)\b/i.test(hay)) {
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
  if (/\b(pets?|pet\s*(?:food|care|suppl(?:y|ies)|treats?|toys?|portraits?)|dog\s*(?:food|treats?|toys?|collar|leash)|cat\s*(?:food|treats?|litter|toys?)|headsupfortails|supertails|wiggles|zigly|petsy|purrandmutt)\b/i.test(hay)) {
    return { category: 'Pets & Pet Care', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(lifestyle|fashion|fitness|groom|trimmer|shav|hair|cosmetic|beauty|personal)\b/i.test(hay)) {
    return { category: 'Lifestyle & Grooming', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(electronic|electronics|tech|gadget|bluetooth)\b/i.test(hay)) {
    return { category: 'Electronics', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }

  // Pass 2: Brand-only hints when no explicit product-type keyword matched.
  if (/\b(mycosiq|be\s*neude|neude|skeyndor|world\s+of\s+asaya|asaya|plum|dot\s*&\s*key|kama|swiss\s*beauty|mcaffeine|minimalist)\b/i.test(hay)) {
    return { category: 'Skincare & Beauty', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(bla\s*bli\s*blu|denver)\b/i.test(hay)) {
    return { category: 'Fragrances & Perfumes', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(lotto\s*sport|lotto)\b/i.test(hay)) {
    return { category: 'Footwear', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(my\s*designation)\b/i.test(hay)) {
    return { category: 'Apparel', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(superyou)\b/i.test(hay)) {
    return { category: 'Nutrition & Wellness', sectorCode: 'SECTOR_G_LIFESTYLE' };
  }
  if (/\b(boat|noise|fire-boltt)\b/i.test(hay)) {
    return { category: 'Audio & Wearables', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }
  if (/\b(acer|aspire|swift|nitro)\b/i.test(hay)) {
    return { category: 'Laptops & Tech', sectorCode: 'SECTOR_B_ELECTRONICS' };
  }

  return {
    category: rawCategory && rawCategory.trim() ? rawCategory.trim() : fallbackCategory,
    sectorCode: 'SECTOR_G_LIFESTYLE'
  };
}
