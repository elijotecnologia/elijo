/* ============================================================
   ELIJO TECNOLOGÍA — Aplicación del Catálogo y Cotizador 3D
   Integración con Google Sheets + Búsqueda + Visualización 3D + Cotizador + Proforma PDF
   ============================================================= */

'use strict';

// ─── WhatsApp (desde la configuración) ────────────────────────────────────
const WHATSAPP_NUMBER = (typeof SHEETS_CONFIG !== 'undefined')
  ? SHEETS_CONFIG.WHATSAPP_NUMBER
  : '51918394348';

// ─── Seguridad: escape y saneamiento de datos externos ───────────────────
const HTML_ESCAPE_MAP = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;',
  '"': '&quot;', "'": '&#39;', '`': '&#96;'
};

/** Escapa cualquier valor para insertarlo como texto o atributo HTML. */
function escapeHTML(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"'`]/g, ch => HTML_ESCAPE_MAP[ch]);
}

/** Solo permite http(s), rutas relativas y protocolo-relativas. Bloquea javascript:, data:, vbscript:, etc. */
function sanitizeUrl(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  const raw = String(value).trim();
  if (!raw) return fallback;
  if (/^(https?:)?\/\//i.test(raw)) return raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return fallback;
  return raw;
}

function escapeAttr(value) { return escapeHTML(value); }

// ─── Imágenes: fallback único y archivos ausentes conocidos ──────────────
// El catálogo real (Google Sheets) referencia estos archivos, pero no existen
// en /image. Se resuelven al placeholder para evitar 404 en cada visita.
const PRODUCT_IMAGE_FALLBACK = 'image/placeholder.svg';
const KNOWN_MISSING_IMAGES = new Set([
  'image/4503.webp',
  'image/4505.webp',
  'image/4506.webp',
  'image/4507.webp',
  'image/4266.webp',
  'image/3938.webp',
  'image/nan.webp',
]);

/** Devuelve una URL de imagen segura y existente; si falta, usa el placeholder. */
function resolveProductImage(value) {
  const safe = sanitizeUrl(value, PRODUCT_IMAGE_FALLBACK);
  return KNOWN_MISSING_IMAGES.has(safe) ? PRODUCT_IMAGE_FALLBACK : safe;
}

/** Fallback de imágenes de producto (sin bucles si el placeholder fallara). */
function handleProductImageError(img) {
  if (!img || img.dataset.broken === '1') return;
  img.dataset.broken = '1';
  img.src = PRODUCT_IMAGE_FALLBACK;
}

// ─── Acceso defensivo a localStorage (modo privado / storage bloqueado) ──
const memoryStorage = new Map();

function storageGet(key) {
  try {
    const value = window.localStorage.getItem(key);
    if (value !== null) return value;
  } catch (err) {
    // storage bloqueado → fallback a memoria
  }
  return memoryStorage.has(key) ? memoryStorage.get(key) : null;
}

function storageSet(key, value) {
  memoryStorage.set(key, value);
  try {
    window.localStorage.setItem(key, value);
  } catch (err) {
    console.warn(`⚠️ Elijo Tech: no se pudo guardar "${key}" en localStorage; se usará memoria.`);
  }
}

// ─── Lista de productos reactivos ──────
let PRODUCTS = [];

// Seed aleatorio de sesión para ordenamiento "Variedad" — se genera una vez por carga de página.
// Esto garantiza que los productos se mezclen diferente en cada visita pero no se reordenen
// constantemente mientras el usuario navega.
const SESSION_SHUFFLE_SEED = Math.random();

/** Fisher-Yates shuffle determinístico usando el seed de sesión como base. */
function shuffleArrayBySeed(arr, seed) {
  const a = [...arr];
  // Generador de pseudo-aleatoriedad simple (mulberry32)
  let s = Math.floor(seed * 0xffffffff) >>> 0;
  const rand = () => {
    s ^= s << 13; s ^= s >> 17; s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ─── Estado Global ───────────────────────────────────────────
let state = {
  search: '',
  category: 'all',
  brands: new Set(),
  conditions: new Set(),
  minDiscount: 0,
  priceMin: 0,
  priceMax: Infinity,
  sort: 'variety',
  loading: true,
  source: 'demo', // 'sheets' | 'demo'
  lastSync: null,
  only3D: false, // Filtro 🔥 Solo productos 3D
  renderLimit: 24,
  filterSignature: '',
  currentList: [], // lista filtrada vigente (para la carga progresiva)
  
  // Nuevos filtros inteligentes
  ram: new Set(), // Capacidades de memoria RAM
  processor: new Set(), // Modelos de procesador
  storage: new Set(), // Tipo y capacidad de almacenamiento
  screenSize: new Set(), // Tamaños de pantalla seleccionados
};

// ─── Estado de Cotización ────────────────────────────────────
const QUOTATION_STORAGE_KEY = 'elijo_quotation';
const QUOTE_CLIENT_KEY = 'elijo_quote_client';
const QUOTE_COUNTER_KEY = 'elijo_quote_counter';
const QUOTE_VALIDITY_DAYS = 3;

function sanitizeQuotationItem(item) {
  if (!item || typeof item !== 'object') return null;
  const id = (item.id !== null && item.id !== undefined) ? String(item.id).trim() : '';
  if (!id) return null;
  const price = Number(item.price);
  const qty = parseInt(item.qty, 10);
  return {
    id,
    name: typeof item.name === 'string' ? item.name.slice(0, 300) : '',
    brand: typeof item.brand === 'string' ? item.brand.slice(0, 120) : '',
    price: Number.isFinite(price) && price >= 0 ? price : 0,
    image: typeof item.image === 'string' ? item.image.slice(0, 500) : '',
    category: typeof item.category === 'string' ? item.category.slice(0, 60) : '',
    qty: (Number.isFinite(qty) && qty > 0) ? Math.min(qty, 999) : 1,
  };
}

function loadQuotation() {
  try {
    const raw = storageGet(QUOTATION_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(sanitizeQuotationItem).filter(Boolean);
  } catch (err) {
    console.warn('⚠️ Elijo Tech: cotización guardada inválida; se inicia vacía.');
    return [];
  }
}

function loadQuoteClient() {
  try {
    const raw = storageGet(QUOTE_CLIENT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (err) {
    return {};
  }
}

function saveQuoteClient() {
  const data = {
    name: (document.getElementById('quote-client-name')?.value || '').trim(),
    company: (document.getElementById('quote-client-company')?.value || '').trim(),
    ruc: (document.getElementById('quote-client-ruc')?.value || '').trim(),
    address: (document.getElementById('quote-client-address')?.value || '').trim(),
  };
  storageSet(QUOTE_CLIENT_KEY, JSON.stringify(data));
}

function nextQuoteNumber() {
  let n = 0;
  try { n = parseInt(storageGet(QUOTE_COUNTER_KEY) || '0', 10) || 0; } catch (_) { n = 0; }
  n += 1;
  storageSet(QUOTE_COUNTER_KEY, String(n));
  return n;
}

let quotation = loadQuotation();

// ═════════════════════════════════════════════════════════════
// INTEGRACIÓN CON GOOGLE SHEETS Y PARSER DE DATOS
// ═════════════════════════════════════════════════════════════

/**
 * Analizar una fila CSV respetando los campos entre comillas que pueden contener comas.
 */
function parseCSVRow(row) {
  const resultado = [];
  let actual = '';
  let inQuotes = false;

  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === '"') {
      if (inQuotes && row[i + 1] === '"') {
        actual += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      resultado.push(actual.trim());
      actual = '';
    } else {
      actual += ch;
    }
  }
  resultado.push(actual.trim());
  return resultado;
}

/**
 * Analizar la cadena de especificaciones: "Clave1:Valor1|Clave2:Valor2" → { Clave1: 'Valor1', ... }
 */
function parseSpecs(specsStr) {
  if (!specsStr || specsStr.trim() === '') return {};
  const specs = {};
  specsStr.split('|').forEach(pair => {
    const colonIdx = pair.indexOf(':');
    if (colonIdx > -1) {
      const key = pair.slice(0, colonIdx).trim();
      const val = pair.slice(colonIdx + 1).trim();
      if (key) specs[key] = val;
    }
  });
  return specs;
}

/**
 * Analizar la cadena de etiquetas: "Tag1,Tag2,Tag3" → ['Tag1', 'Tag2', 'Tag3']
 */
function parseTags(tagsStr) {
  if (!tagsStr || tagsStr.trim() === '') return [];
  return tagsStr.split(',').map(t => t.trim()).filter(Boolean);
}

/**
 * Normaliza un precio proveniente de la hoja (número o texto tipo "S/2,089").
 * En es-PE la coma es separador de miles y el punto decimal, pero la hoja
 * también puede traer "69,90". Regla: grupo de 3 dígitos tras la coma = miles;
 * en cualquier otro caso la coma es decimal.
 */
function parsePriceValue(value) {
  if (value === null || value === undefined) return NaN;
  let raw = String(value).trim().replace(/[^\d.,]/g, '');
  if (!raw) return NaN;

  const lastComma = raw.lastIndexOf(',');
  const lastDot = raw.lastIndexOf('.');

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      raw = raw.replace(/\./g, '').replace(/,/g, '.'); // 1.234,56
    } else {
      raw = raw.replace(/,/g, '');                      // 1,234.56
    }
  } else if (lastComma !== -1) {
    const parts = raw.split(',');
    const miles = parts.length > 2 || (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3);
    raw = miles ? parts.join('') : parts.join('.');
  }

  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * Convertir una fila CSV en objeto de producto con soporte de ID, imagen y modelo 3D.
 */
function rowToProduct(cells, index) {
  const [
    id, name, brand, category, price, oldPrice, badge,
    image, description, specs, tags, featured, has3D
  ] = cells;

  if (!name || !price) return null; // Omite filas vacías

  const rawId = id && String(id).trim() ? String(id).trim() : `prod-${101 + index}`;
  const parsedPrice = parsePriceValue(price);
  const parsedOldPrice = oldPrice && oldPrice.trim() !== ''
    ? parsePriceValue(oldPrice)
    : null;

  // Formato de imagen: image/[id].jpg según requerimiento y Google Sheets
  let imagePath = (image || '').trim();
  if (!imagePath) {
    imagePath = 'image/placeholder.svg';
  } else if (!imagePath.startsWith('http') && !imagePath.startsWith('image/') && !imagePath.startsWith('images/')) {
    imagePath = `image/${imagePath}`;
  }
  imagePath = resolveProductImage(imagePath);

  // Indicador 3D: solo si la hoja lo indica explicitamente (la hoja actual no tiene columna has3D)
  const is3D = has3D !== undefined && has3D !== null && String(has3D).trim() !== ''
    ? String(has3D).trim().toUpperCase() === 'TRUE'
    : false;

  return {
    id: rawId,
    name: name.trim(),
    brand: (brand || '').trim(),
    category: (category || '').trim().toLowerCase(),
    price: isNaN(parsedPrice) ? 0 : parsedPrice,
    oldPrice: parsedOldPrice && !isNaN(parsedOldPrice) ? parsedOldPrice : null,
    badge: badge && badge.trim() !== '' ? badge.trim().toLowerCase() : null,
    image: imagePath,
    has3D: is3D,
    description: (description || '').trim(),
    specs: parseSpecs(specs),
    tags: parseTags(tags),
    featured: String(featured).trim().toUpperCase() === 'TRUE',
  };
}

/**
 * Obtener productos desde Google Sheets CSV
 */
async function fetchFromGoogleSheets(csvUrl) {
  const url = csvUrl + (csvUrl.includes('?') ? '&' : '?');

  const response = await fetch(url, {
    method: 'GET',
    headers: { 'Accept': 'text/csv,text/plain,*/*' },
  });

  if (!response.ok) {
    throw new Error(`Error HTTP ${response.status}: ${response.statusText}`);
  }

  const csvText = await response.text();
  const rows = csvText.split('\n').filter(r => r.trim() !== '');

  if (rows.length < 2) {
    throw new Error('La hoja de Google Sheets está vacía o no tiene datos de productos');
  }

  const productos = [];
  for (let i = 1; i < rows.length; i++) {
    const cells = parseCSVRow(rows[i]);
    const producto = rowToProduct(cells, i - 1);
    if (producto) productos.push(producto);
  }

  if (productos.length === 0) {
    throw new Error('No se encontraron productos válidos en la hoja');
  }

  return productos;
}

/**
 * Cargar productos
 */
async function loadProducts() {
  showLoadingState();

  const config = typeof SHEETS_CONFIG !== 'undefined' ? SHEETS_CONFIG : {};
  const csvUrl = config.SHEETS_CSV_URL || '';

  if (csvUrl && csvUrl.startsWith('http')) {
    try {
      updateSyncBanner('syncing');
      const productos = await fetchFromGoogleSheets(csvUrl);
      PRODUCTS = productos;
      state.source = 'sheets';
      state.lastSync = new Date();
      updateSyncBanner('success', productos.length);
      console.log(`✅ Elijo Tech: ${productos.length} productos cargados desde Google Sheets`);
    } catch (err) {
      console.warn('⚠️ Elijo Tech: Error al cargar Google Sheets:', err.message);
      if (config.FALLBACK_TO_DEMO !== false) {
        PRODUCTS = (typeof PRODUCTOS_DEMO !== 'undefined') ? PRODUCTOS_DEMO : [];
        state.source = 'demo';
        updateSyncBanner('error', 0, err.message);
      } else {
        PRODUCTS = [];
        updateSyncBanner('error', 0, err.message);
      }
    }
  } else {
    PRODUCTS = (typeof PRODUCTOS_DEMO !== 'undefined') ? PRODUCTOS_DEMO : [];
    state.source = 'demo';
    updateSyncBanner('demo');
  }

  PRODUCTS = prepareProducts(PRODUCTS);
  state.loading = false;
  renderCategoryPills();
  renderDropdownCategories();
  renderBrandFilters();
  renderMasterFiltersSidebar();
  renderProducts();
  renderOffers();
  updateQuotationUI();

  // Controlar hash de producto (enlace profundo compartido): siempre, sin depender de intro
  handleProductHash();

  const refreshMins = config.AUTO_REFRESH_MINUTES || 0;
  if (refreshMins > 0 && csvUrl) {
    setInterval(() => refreshProducts(csvUrl), refreshMins * 60 * 1000);
  }
}

/**
 * Recarga silenciosa en segundo plano
 */
async function refreshProducts(csvUrl) {
  try {
    const productos = await fetchFromGoogleSheets(csvUrl);
    PRODUCTS = prepareProducts(productos);
    state.source = 'sheets';
    state.lastSync = new Date();
    updateSyncBanner('success', productos.length);
    renderCategoryPills();
    renderDropdownCategories();
    renderBrandFilters();
    renderMasterFiltersSidebar();
    renderProducts();
    renderOffers();
  } catch (err) {
    console.warn('⚠️ Elijo Tech: Error al actualizar:', err.message);
  }
}

// ═════════════════════════════════════════════════════════════
// BANNER DE SINCRONIZACIÓN
// ═════════════════════════════════════════════════════════════
const SHOW_SYNC_STATUS = false;
function updateSyncBanner(status, count = 0, errorMsg = '') {
  const banner = document.getElementById('sheets-sync-banner');
  if (!SHOW_SYNC_STATUS) {
    // El estado de sincronización está oculto por diseño: retirar el aviso estático
    // "Cargando productos…" para que no quede visible indefinidamente.
    if (banner) banner.style.display = 'none';
    return;
  }
  if (!banner) return;

  const messages = {
    syncing: 'Sincronizando con Google Sheets…',
    success: ` ✓ ${count} productos sincronizados desde Google Sheets`,
    error: `⚠ Error de sincronización — usando datos de ejemplo. (${errorMsg})`,
    demo: '📋 Modo demo · Elijo Tecnología',
  };

  banner.className = `sheets-sync-banner banner-${status}`;
  banner.innerHTML = `<span>${escapeHTML(messages[status])}</span>`;
}

// ═════════════════════════════════════════════════════════════
// CARGANDO ESQUELETO
// ═════════════════════════════════════════════════════════════
function showLoadingState() {
  const grid = document.getElementById('products-grid');
  const countEl = document.getElementById('products-count');
  if (countEl) countEl.innerHTML = 'Cargando productos…';

  if (grid) {
    grid.innerHTML = Array.from({ length: 8 }, () => `
      <div class="product-card skeleton-card" aria-hidden="true">
        <div class="skeleton skeleton-img"></div>
        <div class="product-body">
          <div class="skeleton skeleton-line short"></div>
          <div class="skeleton skeleton-line"></div>
          <div class="skeleton skeleton-line medium"></div>
          <div class="skeleton skeleton-footer"></div>
        </div>
      </div>
    `).join('');
  }
}

// ─── Ayudas de formato ───────────────────────────────────────
function formatPrice(price) {
  return `S/ ${price.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function badgeHTML(badge) {
  if (!badge) return '';
  const key = String(badge).trim().toLowerCase();
  // Identificación automática de Claro con plan S/ 69.90
  // Los datos vienen de Google Sheets con la etiqueta "CLARO 69.90"
  const isClaro69 = key === 'claro 69.90' || key === 'claro69.90' || key.includes('69.90');
  const labels = {
    new: 'Nuevo',
    hot: '🔥 Popular',
    sale: 'Oferta',
    stock: 'Disponible',
    agotado: 'Agotado',
    proximamente: 'Próximamente',
    nuevo: 'Nuevo',
    reacondicionado: 'Reacondicionado',
    claro: 'CLARO',
  };
  const safeKey = key.replace(/[^a-z0-9_-]/g, '');
  // Badge rojo elegante para Claro con plan S/ 69.90
  if (isClaro69) {
    return `<span class="product-badge badge-claro-69">${escapeHTML(labels.claro || 'CLARO')} · S/ 69.90</span>`;
  }
  // Badge FULL CLARO: para celulares con identificación de plan completo
  const isFullClaro = state.category === 'celulares' && isClaro69;
  if (isFullClaro) {
    return `<span class="product-badge badge-full-claro">FULL CLARO</span>`;
  }
  return `<span class="product-badge badge-${safeKey}">${escapeHTML(labels[key] || key)}</span>`;
}

function whatsappLink(product) {
  const msg = encodeURIComponent(
    `¡Hola! Estoy interesado/a en el producto:\n*${product.name}*\nPrecio: ${formatPrice(product.price)}\n¿Podría darme más información?`
  );
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${msg}`;
}

// ─── Reusable product share url function ─────────────────────────────────────
function getProductShareUrl(productId) {
  const baseUrl = window.location.href.split('#')[0];
  return `${baseUrl}#producto-${encodeURIComponent(productId)}`;
}

// ─── Custom Toast helper ─────────────────────────────────────────────────────
function showToast(message) {
  const notification = document.createElement('div');
  notification.className = 'info-toast';
  notification.innerHTML = `<span>${escapeHTML(message)}</span>`;
  document.body.appendChild(notification);
  setTimeout(() => notification.classList.add('active'), 10);
  setTimeout(() => {
    notification.classList.remove('active');
    setTimeout(() => notification.remove(), 300);
  }, 2500);
}

// ─── Function to copy to clipboard with a toast ──────────────────────────────
function fallbackCopyToClipboard(url) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url)
      .then(() => {
        showToast('🔗 Enlace del producto copiado');
      })
      .catch(err => {
        console.error('Error al copiar al portapapeles:', err);
        const el = document.createElement('textarea');
        el.value = url;
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        document.body.removeChild(el);
        showToast('🔗 Enlace del producto copiado');
      });
  } else {
    const el = document.createElement('textarea');
    el.value = url;
    document.body.appendChild(el);
    el.select();
    document.execCommand('copy');
    document.body.removeChild(el);
    showToast('🔗 Enlace del producto copiado');
  }
}

// ─── Global sharing function ─────────────────────────────────────────────────
async function shareProduct(productId, event) {
  if (event) {
    event.preventDefault();
    event.stopPropagation();
  }
  const p = PRODUCTS.find(x => String(x.id) === String(productId));
  if (!p) return;

  const url = getProductShareUrl(p.id);
  const title = `Elijo Tecnología — ${p.name}`;
  const text = `Mira este producto en Elijo Tecnología: ${p.name}`;

  if (navigator.share) {
    try {
      await navigator.share({
        title: title,
        text: text,
        url: url
      });
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.error('Error al compartir con Web Share:', err);
        fallbackCopyToClipboard(url);
      }
    }
  } else {
    fallbackCopyToClipboard(url);
  }
}

// ─── Custom isotype action pill HTML rendering function ─────────────────────
function renderProductActionsPill(p, isModal = false) {
  const svgClass = isModal ? 'pill-isotype-svg modal-isotype-svg' : 'pill-isotype-svg';
  const pillClass = isModal ? 'product-actions-pill modal-actions-pill' : 'product-actions-pill';
  const id = escapeAttr(p.id);

  return `
    <div class="${pillClass}">
      <button class="pill-action pill-action-quote"
        ${isModal ? 'id="modal-add-quote-btn"' : 'data-action="add" data-id="' + id + '"'}
        aria-label="Añadir a Cotización" title="Añadir a Cotización">
        <svg class="${svgClass}" width="14" height="14" viewBox="0 0 100 32" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="20" cy="16" r="10" stroke="currentColor" stroke-width="7"/>
          <rect x="42" y="7" width="50" height="18" rx="9" stroke="currentColor" stroke-width="7"/>
        </svg>
        <span>Cotizar</span>
      </button>
      <div class="pill-divider"></div>
      <a href="${escapeAttr(whatsappLink(p))}" target="_blank" rel="noopener noreferrer"
        class="pill-action pill-action-whatsapp"
        ${isModal ? 'id="modal-whatsapp-btn"' : 'data-action="whatsapp"'}
        aria-label="Consultar por WhatsApp" title="Consultar por WhatsApp">
        <svg class="${svgClass}" width="14" height="14" viewBox="0 0 100 32" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="20" cy="16" r="10" fill="currentColor"/>
          <rect x="42" y="7" width="50" height="18" rx="9" stroke="currentColor" stroke-width="7"/>
        </svg>
        <span>Consultar</span>
      </a>
      <div class="pill-divider"></div>
      <button class="pill-action pill-action-share"
        ${isModal ? 'id="modal-share-btn"' : 'data-action="share" data-id="' + id + '"'}
        aria-label="Compartir producto" title="Compartir producto">
        <svg class="${svgClass}" width="14" height="14" viewBox="0 0 100 32" fill="none" xmlns="http://www.w3.org/2000/svg">
          <circle cx="20" cy="16" r="10" stroke="currentColor" stroke-width="7"/>
          <rect x="42" y="7" width="50" height="18" rx="9" stroke="currentColor" stroke-width="7"/>
        </svg>
        <span>Compartir</span>
      </button>
    </div>
  `;
}

// ─── Control de Hash (URL Directa por Producto) ──────────────────────────────
function handleProductHash() {
  const hash = window.location.hash;
  if (hash && hash.startsWith('#producto-')) {
    let productId = hash.slice('#producto-'.length);
    try { productId = decodeURIComponent(productId); } catch (_) {}
    const p = PRODUCTS.find(x => String(x.id) === String(productId));
    if (p) {
      openModal(p.id);
    }
  }
}

// ─── Introducción de marca ─────────────────────────────────────────
function initBrandIntro() {
  const overlay = document.getElementById('brand-intro-overlay');
  if (overlay) overlay.remove();
  handleProductHash();
}

// ─── Sistema Dinámico de Banners Publicitarios (Detección Automática & Crossfade) ──────
async function initBannerSystem() {
  const container = document.getElementById('dynamic-banner');
  if (!container || typeof BANNER_CONFIG === 'undefined' || !BANNER_CONFIG.active) return;

  // ─── Lista primaria WebP (hardcoded para garantía total) ───────────────
  // Estos son los banners WebP existentes en /banners/.
  // Son la PRIMERA FUENTE. Los SVG solo son fallback si falla la imagen individual.
  const WEBP_BANNERS = [
    'banner-01.webp',
    'banner-03.webp',
    'banner-04.webp',
    'banner-05.webp',
    'banner-07.webp',
    'banner-08.webp',
    'banner-09.webp',
    'banner-10.webp',
    'banner-11.webp'
  ];

  // ─── Orden estricto de prioridad de extensiones ─────────────────────────
  const formatPriority = { '.webp': 1, '.jpeg': 2, '.jpg': 3, '.png': 4, '.svg': 5 };

  // ─── Intentar cargar banners.json para detectar banners adicionales ──────
  // (ej: si el usuario agrega banner-11.jpeg en el futuro)
  let rawFiles = [...WEBP_BANNERS]; // arrancar con los WebP hardcodeados

  try {
    const res = await fetch('banners/banners.json');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        // Combinar: los de banners.json + los hardcodeados, priorizando banners.json
        const combined = new Set([...data, ...WEBP_BANNERS]);
        rawFiles = [...combined];
      }
    }
  } catch (_) {
    // Silencioso: si banners.json no está disponible, usamos los JPEG hardcodeados
  }

  // ─── Agrupar por nombre base, respetando prioridad de formato ───────────
  const grouped = new Map();

  rawFiles.forEach(file => {
    const match = file.match(/^(.+?)(\.[a-zA-Z0-9]+)$/);
    if (!match) return;
    const base = match[1].toLowerCase();
    const ext  = match[2].toLowerCase();

    if (!(ext in formatPriority)) return;

    if (!grouped.has(base)) {
      grouped.set(base, { file, ext, priority: formatPriority[ext] });
    } else {
      const current = grouped.get(base);
      if (formatPriority[ext] < current.priority) {
        grouped.set(base, { file, ext, priority: formatPriority[ext] });
      }
    }
  });

  // ─── Ordenar numéricamente (banner-01, banner-02, ..., banner-10) ────────
  const sortedBases = [...grouped.keys()].sort((a, b) => {
    const numA = parseInt((a.match(/\d+/) || [0])[0], 10);
    const numB = parseInt((b.match(/\d+/) || [0])[0], 10);
    if (numA !== numB) return numA - numB;
    return a.localeCompare(b);
  });

  let slides = sortedBases.map(base => {
    const item = grouped.get(base);
    return {
      id: base,
      image: `banners/${item.file}`,
      link: '#catalogo'
    };
  });

  // ─── Fallback final solo si no hay slides en absoluto ───────────────────
  if (slides.length === 0 && BANNER_CONFIG.slides && BANNER_CONFIG.slides.length > 0) {
    slides = BANNER_CONFIG.slides;
  }

  if (slides.length === 0) return;

  let activeSlides = [...slides];
  let currentIndex = 0;
  let timer = null;
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const renderSlider = () => {
    if (activeSlides.length === 0) {
      container.setAttribute('hidden', '');
      return;
    }

    const slidesHTML = activeSlides.map((s, idx) => `
      <div class="banner-slide ${idx === 0 ? 'active' : ''}" data-index="${idx}" data-slide-id="${escapeAttr(s.id)}">
        <a href="${escapeAttr(sanitizeUrl(s.link, '#catalogo'))}" class="banner-slide-link">
          <img src="${escapeAttr(sanitizeUrl(s.image))}" alt="Banner publicitario ${idx + 1}" class="banner-slide-img" loading="${idx === 0 ? 'eager' : 'lazy'}" decoding="async" onerror="handleBannerImageError(this)" />
        </a>
      </div>
    `).join('');

    const dotsHTML = activeSlides.length > 1 ? `
      <div class="banner-dots">
        ${activeSlides.map((_, idx) => `
          <button class="banner-dot ${idx === 0 ? 'active' : ''}" data-idx="${idx}" aria-label="Ir a banner ${idx + 1}"></button>
        `).join('')}
      </div>
    ` : '';

    container.innerHTML = `
      <div class="banner-slider-container">
        <div class="banner-slider-track">
          ${slidesHTML}
        </div>
        ${dotsHTML}
      </div>
    `;

    container.removeAttribute('hidden');
    bindEvents();
  };

  const bindEvents = () => {
    container.querySelectorAll('.banner-slide-link').forEach(link => {
      link.addEventListener('click', (e) => {
        if (link.getAttribute('href') === '#catalogo') { e.preventDefault(); scrollToCatalog(); }
      });
    });
    const slideElements = container.querySelectorAll('.banner-slide');
    const dotElements   = container.querySelectorAll('.banner-dot');

    const goToSlide = (index) => {
      if (activeSlides.length === 0) return;
      currentIndex = index % activeSlides.length;
      slideElements.forEach((el, i) => {
        if (i === currentIndex) el.classList.add('active');
        else el.classList.remove('active');
      });
      dotElements.forEach((dot, i) => {
        if (i === currentIndex) dot.classList.add('active');
        else dot.classList.remove('active');
      });
    };

    const startTimer = () => {
      if (timer) clearInterval(timer);
      if (!reduceMotion && activeSlides.length > 1) {
        timer = setInterval(() => {
          const nextIdx = (currentIndex + 1) % activeSlides.length;
          goToSlide(nextIdx);
        }, BANNER_CONFIG.transitionInterval || 5000);
      }
    };

    dotElements.forEach(dot => {
      dot.addEventListener('click', (e) => {
        e.preventDefault();
        const idx = parseInt(dot.dataset.idx, 10);
        goToSlide(idx);
        startTimer();
      });
    });

    container.onmouseenter = () => { if (timer) clearInterval(timer); };
    container.onmouseleave = () => startTimer();

    startTimer();
  };

  // Manejo de errores si una imagen individual falla al cargar
  window.handleBannerImageError = (imgEl) => {
    console.warn(`⚠️ Error al cargar imagen de banner: ${imgEl.src}. Omitiendo slide...`);
    const slideEl = imgEl && imgEl.closest ? imgEl.closest('.banner-slide') : null;
    const slideId = slideEl ? slideEl.dataset.slideId : null;
    activeSlides = activeSlides.filter(s => s.id !== slideId);
    if (activeSlides.length === 0 && BANNER_CONFIG.slides && BANNER_CONFIG.slides !== activeSlides) {
      activeSlides = [...BANNER_CONFIG.slides];
    }
    renderSlider();
  };

  renderSlider();
}

// ═════════════════════════════════════════════════════════════
// MÉTRICAS DE ENGAGEMENT ELIMINADAS (Etapa 1)
// Se retiraron las visitas y valoraciones inventadas (sin backend real).
// Cualquier métrica futura debe provenir de datos verificados.
// ═════════════════════════════════════════════════════════════

// ═════════════════════════════════════════════════════════════
// MOTOR DE MARKETING PSICOLÓGICO (100% client-side)
// Evalúa nombre y categoría del producto → genera badgeTexto + beneficioLlave
// ═════════════════════════════════════════════════════════════

function getMarketingLayer(product) {
  const name = (product.name || '').toLowerCase();
  const cat  = (product.category || '').toLowerCase();
  const brand = (product.brand || '').toLowerCase();

  // ── Reglas de Badge psicológico ──────────────────────────────
  let badgeTexto = '';

  if (name.includes('gamer') || name.includes('gaming') || name.includes('rog') || name.includes('rtx')) {
    badgeTexto = '⚡ Alto Rendimiento';
  } else if (name.includes('pro') || brand.includes('apple') || name.includes('ultra')) {
    badgeTexto = '✓ Versión Pro';
  } else if (name.includes('ecotank') || name.includes('láser') || name.includes('laser')) {
    badgeTexto = '💰 Ahorro Total';
  } else if (name.includes('mesh') || name.includes('wifi 6') || name.includes('wi-fi 6')) {
    badgeTexto = '📶 Cobertura Total';
  } else if (name.includes('ssd') || name.includes('nvme') || name.includes('m.2')) {
    badgeTexto = '🚀 Ultra Velocidad';
  } else if (cat === 'celulares' || cat === 'tabletas') {
    badgeTexto = '⭐ Elección Top';
  } else if (cat === 'monitores') {
    badgeTexto = '🎨 Imagen Premium';
  } else if (cat === 'componentes') {
    badgeTexto = '🔧 Upgrade Ideal';
  } else if (cat === 'perifericos') {
    badgeTexto = '🖱️ Control Total';
  } else if (cat === 'software') {
    badgeTexto = '🔒 Licencia Oficial';
  } else if (cat === 'impresoras') {
    badgeTexto = '🖨️ Lista para Usar';
  } else if (cat === 'redes') {
    badgeTexto = '📡 Siempre Conectado';
  } else {
    badgeTexto = '✓ Recomendado';
  }

  // ── Micro-frase de beneficio clave ────────────────────────────
  let beneficioLlave = '';

  if (name.includes('gamer') || name.includes('rtx') || name.includes('rog')) {
    beneficioLlave = 'Juega sin límites ni lag';
  } else if (cat === 'laptops' && (name.includes('ultrabook') || name.includes('pavilion') || name.includes('hp'))) {
    beneficioLlave = 'Ligera, lista para llevar';
  } else if (cat === 'laptops') {
    beneficioLlave = 'Trabaja y estudia sin pausas';
  } else if (cat === 'celulares' && name.includes('ultra')) {
    beneficioLlave = 'Fotografía profesional en tu bolsillo';
  } else if (cat === 'celulares') {
    beneficioLlave = 'Conectado todo el día';
  } else if (cat === 'tabletas') {
    beneficioLlave = 'Crea y consume donde quieras';
  } else if (cat === 'componentes' && (name.includes('rtx') || name.includes('gpu') || name.includes('geforce'))) {
    beneficioLlave = 'Gráficos que te dejan sin aliento';
  } else if (cat === 'componentes') {
    beneficioLlave = 'Dale vida a tu PC';
  } else if (cat === 'impresoras' && name.includes('ecotank')) {
    beneficioLlave = 'Imprime miles de páginas a bajo costo';
  } else if (cat === 'impresoras') {
    beneficioLlave = 'Lista para imprimir hoy mismo';
  } else if (cat === 'monitores' && (name.includes('165hz') || name.includes('144hz'))) {
    beneficioLlave = 'Fluidez que se nota al instante';
  } else if (cat === 'monitores') {
    beneficioLlave = 'Más espacio visual para trabajar';
  } else if (cat === 'almacenamiento' && name.includes('ssd')) {
    beneficioLlave = 'Arranca en segundos, no minutos';
  } else if (cat === 'almacenamiento') {
    beneficioLlave = 'Lleva tus archivos a cualquier lugar';
  } else if (cat === 'redes') {
    beneficioLlave = 'Sin zonas muertas en tu hogar';
  } else if (cat === 'software') {
    beneficioLlave = 'Listo para usar sin configuraciones';
  } else if (cat === 'perifericos') {
    beneficioLlave = 'Siente la diferencia al primer toque';
  } else {
    beneficioLlave = 'Elige con confianza, elige mejor';
  }

  return { badgeTexto, beneficioLlave };
}

// ─── Ayudantes calculados ─────────────────────────────────────────
function getAllBrands() {
  return [...new Set(PRODUCTS.map(p => p.brand))].filter(Boolean).sort();
}

/* ═══════════════════════════════════════════════════════════════
   FILTROS INTELIGENTES — extracción basada en campos reales
   (RAM, Procesador, SSD/Almacenamiento y Tamaño Pantalla).
   Si un producto no tiene el campo, no se le atribuye el valor.
   ═══════════════════════════════════════════════════════════════ */
const RAM_ALLOWED_GB = new Set([1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 36, 48, 64, 96, 128]);
const RAM_FILTER_CATEGORIES = new Set(['laptops', 'componentes', 'tabletas', 'pcs']);
const PROCESSOR_FILTER_CATEGORIES = new Set(['laptops', 'componentes', 'pcs']);
const STORAGE_FILTER_CATEGORIES = new Set(['laptops', 'celulares', 'tabletas', 'almacenamiento', 'componentes', 'pcs']);
const SCREEN_FILTER_CATEGORIES = new Set(['laptops', 'monitores', 'tabletas', 'pcs']);

const PROCESSOR_FAMILIES = [
  { id: 'intel-core-i3', label: 'Intel Core i3', regex: /\bcore\s*i3\b/i },
  { id: 'intel-core-i5', label: 'Intel Core i5', regex: /\bcore\s*i5\b/i },
  { id: 'intel-core-i7', label: 'Intel Core i7', regex: /\bcore\s*i7\b/i },
  { id: 'intel-core-i9', label: 'Intel Core i9', regex: /\bcore\s*i9\b/i },
  { id: 'intel-core-ultra-5', label: 'Intel Core Ultra 5', regex: /\bcore\s*ultra\s*5\b/i },
  { id: 'intel-core-ultra-7', label: 'Intel Core Ultra 7', regex: /\bcore\s*ultra\s*7\b/i },
  { id: 'intel-core-3', label: 'Intel Core 3', regex: /\bcore\s*3\b/i },
  { id: 'intel-core-5', label: 'Intel Core 5', regex: /\bcore\s*5\b/i },
  { id: 'amd-ryzen-3', label: 'AMD Ryzen 3', regex: /\bryzen\s*3\b/i },
  { id: 'amd-ryzen-5', label: 'AMD Ryzen 5', regex: /\bryzen\s*5\b/i },
  { id: 'amd-ryzen-7', label: 'AMD Ryzen 7', regex: /\bryzen\s*7\b/i },
  { id: 'amd-ryzen-9', label: 'AMD Ryzen 9', regex: /\bryzen\s*9\b/i },
  { id: 'amd-athlon', label: 'AMD Athlon', regex: /\bathlon\b/i },
];
const PROCESSOR_LABELS = PROCESSOR_FAMILIES.reduce((acc, f) => { acc[f.id] = f.label; return acc; }, {});

/** Busca el primer valor de spec cuya clave cumpla el predicado. */
function findSpecValue(specs, matcher) {
  const entries = Object.entries(specs || {});
  for (const [key, value] of entries) {
    if (matcher(String(key).trim())) {
      return String(value === null || value === undefined ? '' : value).trim();
    }
  }
  return '';
}

/** Normaliza una capacidad de almacenamiento (>= 32 GB) a "128GB" / "1TB". */
function formatStorageCapacity(num, unit) {
  const value = parseFloat(String(num).replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return null;
  const upper = String(unit).toUpperCase();
  const gb = upper === 'TB' ? value * 1024 : value;
  if (gb < 32) return null; // descarta tasas de transferencia (6 GB/s) y valores no almacenables
  if (upper === 'TB' && Number.isInteger(value)) return `${value}TB`;
  if (gb >= 1024 && gb % 1024 === 0) return `${gb / 1024}TB`;
  return `${Math.round(gb)}GB`;
}

/** Extrae las capacidades de RAM reales de los productos (solo campo RAM). */
function getAllRamCapabilities() {
  const rams = new Set();
  PRODUCTS.forEach(p => {
    const value = getProductRamValue(p);
    if (value) rams.add(value);
  });
  return [...rams].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
}

/** Extrae las familias de procesador reales de los productos. */
function getAllProcessorModels() {
  const models = new Set();
  PRODUCTS.forEach(p => {
    const value = getProductProcessorValue(p);
    if (value) models.add(value);
  });
  const order = {};
  PROCESSOR_FAMILIES.forEach((f, i) => { order[f.id] = i; });
  return [...models].sort((a, b) => (order[a] ?? 99) - (order[b] ?? 99));
}

/** Extrae capacidades y tipos de almacenamiento reales de los productos. */
function getAllStorageCapabilities() {
  const tokens = new Set();
  PRODUCTS.forEach(p => getProductStorageValues(p).forEach(t => tokens.add(t)));
  const typeOrder = { SSD: 1, NVMe: 2, HDD: 3 };
  const CAPACITY_RE = /^\d+(?:\.\d+)?(?:GB|TB)$/i;
  const capGB = (token) => {
    const m = String(token).match(/^(\d+(?:\.\d+)?)(GB|TB)$/i);
    if (!m) return 0;
    return m[2].toUpperCase() === 'TB' ? parseFloat(m[1]) * 1024 : parseFloat(m[1]);
  };
  return [...tokens].sort((a, b) => {
    const aCap = CAPACITY_RE.test(a);
    const bCap = CAPACITY_RE.test(b);
    if (aCap !== bCap) return aCap ? -1 : 1;
    if (aCap && bCap) return capGB(a) - capGB(b) || a.localeCompare(b);
    return (typeOrder[a] || 99) - (typeOrder[b] || 99) || a.localeCompare(b);
  });
}

/** Extrae los tamaños de pantalla reales de los productos. */
function getAllScreenSizes() {
  const sizes = new Set();
  PRODUCTS.forEach(p => {
    const value = getProductScreenSizeValue(p);
    if (value) sizes.add(value);
  });
  return [...sizes].sort((a, b) => parseFloat(a) - parseFloat(b));
}

/* ═══════════════════════════════════════════════════════════════
   BÚSQUEDA INTELIGENTE
   ─ Normaliza mayúsculas, tildes, puntuación y espacios.
   ─ Indexa ID, nombre, marca, modelo, código, specs, tags y descripción.
   ─ Permite palabras en cualquier orden y coincidencias parciales.
   ─ Ordena por relevancia: ID exacto → código → nombre → título → atributos.
   ═══════════════════════════════════════════════════════════════ */
const SEARCH_SYNONYMS = {
  laptop: ['laptop', 'laptops', 'portatil', 'portatiles', 'notebook', 'notebooks'],
  celular: ['celular', 'celulares', 'telefono', 'telefonos', 'smartphone', 'smartphones', 'movil', 'moviles'],
  computadora: ['computadora', 'computadoras', 'pc', 'pcs', 'desktop', 'torre', 'aio'],
  monitor: ['monitor', 'monitores', 'pantalla', 'pantallas'],
  impresora: ['impresora', 'impresoras', 'printer', 'multifuncional', 'multifuncionales'],
  tablet: ['tablet', 'tablets', 'tableta', 'tabletas'],
  audifonos: ['audifonos', 'auriculares', 'headset', 'headsets', 'headphones'],
  teclado: ['teclado', 'teclados', 'keyboard', 'keyboards'],
  mouse: ['mouse', 'mouses', 'raton', 'ratones'],
  almacenamiento: ['almacenamiento', 'disco', 'discos', 'ssd', 'hdd', 'nvme'],
  memoria: ['memoria', 'memorias', 'ram', 'ddr4', 'ddr5'],
  procesador: ['procesador', 'procesadores', 'cpu'],
  grafica: ['grafica', 'graficas', 'gpu', 'tarjeta de video'],
  gaming: ['gaming', 'gamer', 'gamers', 'juegos', 'juego', 'jugar'],
  estudiar: ['estudiar', 'estudio', 'estudiante', 'estudiantes', 'escolar', 'universidad', 'colegio'],
  trabajo: ['trabajo', 'oficina', 'empresarial', 'profesional'],
  inalambrico: ['inalambrico', 'inalambricos', 'bluetooth', 'wifi', 'wireless'],
  reacondicionado: ['reacondicionado', 'reacondicionada', 'refurbished'],
  oferta: ['oferta', 'ofertas', 'promocion', 'promociones', 'descuento'],
};

const SEARCH_STOPWORDS = new Set([
  'de', 'del', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas',
  'y', 'o', 'para', 'por', 'con', 'en', 'al', 'a', 'the', 'and', 'of', 'to',
  'mi', 'tu', 'su', 'que', 'como', 'mas', 'muy', 'me', 'te', 'se', 'lo',
]);

const SEARCH_INDEX_CACHE = new WeakMap();

/** Normaliza texto para comparaciones: minúsculas, sin tildes ni puntuación. */
function normalizeSearchText(value) {
  return String(value === null || value === undefined ? '' : value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Devuelve variantes de un término (sinónimos y plural simple). */
function getSearchVariants(token) {
  const base = normalizeSearchText(token);
  if (!base) return [];
  const variants = new Set([base]);

  const synonyms = SEARCH_SYNONYMS[base];
  if (synonyms) synonyms.forEach(v => variants.add(normalizeSearchText(v)));

  // Plural/singular simple, solo para términos suficientemente largos.
  if (base.length > 4) {
    if (base.endsWith('es')) variants.add(base.slice(0, -2));
    if (base.endsWith('s')) variants.add(base.slice(0, -1));
    variants.add(base + 's');
  }
  return [...variants].filter(Boolean);
}

/** Extrae los tokens significativos de la consulta. */
function getSearchTokens(query) {
  const norm = normalizeSearchText(query);
  if (!norm) return [];
  const all = norm.split(' ').filter(Boolean);
  const meaningful = all.filter(t => !SEARCH_STOPWORDS.has(t));
  return meaningful.length ? meaningful : all;
}

/** Construye (y memoiza) el índice de búsqueda de un producto. */
function getSearchEntry(p) {
  const cached = SEARCH_INDEX_CACHE.get(p);
  if (cached) return cached;

  const specs = p.specs || {};
  const specPairs = [];
  const codes = new Set();
  if (p.id) codes.add(normalizeSearchText(p.id));

  Object.entries(specs).forEach(([key, value]) => {
    const k = normalizeSearchText(key);
    const v = normalizeSearchText(value);
    if (k || v) specPairs.push(`${k} ${v}`);
    if (/(codigo|sku|modelo|model|referencia|part|serie|distribuidor)/.test(k)) {
      if (v) codes.add(v);
      // Un código puede venir con espacios o sufijos: guardamos también compacto.
      const compact = v.replace(/\s+/g, '');
      if (compact) codes.add(compact);
    }
  });

  const entry = {
    id: normalizeSearchText(p.id),
    name: normalizeSearchText(p.name),
    brand: normalizeSearchText(p.brand),
    category: normalizeSearchText(p.category),
    description: normalizeSearchText(p.description),
    tags: normalizeSearchText((p.tags || []).join(' ')),
    specs: specPairs.join(' '),
    codes: [...codes].filter(Boolean),
    all: '',
  };

  entry.all = [
    entry.id, entry.name, entry.brand, entry.category,
    entry.description, entry.tags, entry.specs,
  ].join(' ') + ' ' + normalizeSearchText(p.badge);

  SEARCH_INDEX_CACHE.set(p, entry);
  return entry;
}

/**
 * Puntúa un producto frente a la consulta. 0 = no coincide.
 * Prioridad: ID exacto > código exacto > nombre exacto > inicio de título
 * > título parcial > marca/tag/spec/descripción > palabras sueltas.
 */
function scoreProductSearch(p, queryNorm, tokens) {
  const idx = getSearchEntry(p);
  const q = queryNorm;
  const isNumeric = /^\d+$/.test(q);

  if (q) {
    if (idx.id === q) return 100000;
    if (idx.codes.includes(q)) return 95000;
    if (idx.name === q) return 90000;
    if (idx.name.startsWith(q)) return 82000;
    if (idx.name.includes(q)) return 72000;
    if (idx.brand === q) return 62000;
    if (idx.brand.startsWith(q)) return 56000;
    if (idx.tags.includes(q)) return 50000;
    if (idx.specs.includes(q)) return 46000;
    if (idx.description.includes(q)) return 40000;

    // Búsqueda parcial por ID/código (ej. "437" → 4371).
    if (isNumeric) {
      if (idx.id.startsWith(q)) return 88000;
      if (idx.codes.some(c => c.startsWith(q))) return 86000;
      if (idx.id.includes(q)) return 36000;
      if (idx.codes.some(c => c.includes(q))) return 34000;
    }
  }

  if (!tokens.length) return 0;

  let score = 0;
  for (const token of tokens) {
    const variants = getSearchVariants(token);
    let best = 0;

    for (const v of variants) {
      if (!v) continue;
      if (idx.id === v) best = Math.max(best, 2500);
      else if (idx.codes.includes(v)) best = Math.max(best, 2200);
      else if (idx.id.includes(v) || idx.codes.some(c => c.includes(v))) best = Math.max(best, 1200);
      if (idx.name.includes(v)) best = Math.max(best, 1100);
      if (idx.brand.includes(v)) best = Math.max(best, 850);
      if (idx.tags.includes(v)) best = Math.max(best, 600);
      if (idx.specs.includes(v)) best = Math.max(best, 520);
      if (idx.description.includes(v)) best = Math.max(best, 280);
      if (idx.category.includes(v)) best = Math.max(best, 220);
      if (!best && idx.all.includes(v)) best = 100;
    }

    if (!best) return 0; // todos los términos deben coincidir (en cualquier orden)
    score += best;
  }

  // Bonus por frase exacta dentro del título y por cubrir más términos.
  if (tokens.length > 1 && idx.name.includes(tokens.join(' '))) score += 900;
  return 1000 + score + Math.min(600, tokens.length * 120);
}

/** Deriva la condición comercial real del producto (Nuevo / Reacondicionado). */
function deriveCondition(p) {
  const specs = p.specs || {};
  const haystack = normalizeSearchText([
    specs['Estado'] || '',
    specs['Condición'] || '',
    specs['Condicion'] || '',
    p.badge || '',
  ].join(' '));
  if (/(reacondicion|refurbished|renovad)/.test(haystack)) return 'reacondicionado';
  if (haystack.trim()) return 'nuevo';
  return '';
}

/** Prepara los productos cargados (Sheets o demo) sin cambiar sus datos. */
function prepareProducts(list) {
  list.forEach(p => {
    if (!p.condition) p.condition = deriveCondition(p);
  });
  return list;
}

/** Extrae el valor de RAM de un producto (ej: "8gb") usando solo el campo RAM. */
function getProductRamValue(p) {
  if (!p || !RAM_FILTER_CATEGORIES.has(String(p.category || '').toLowerCase())) return null;
  const raw = findSpecValue(p.specs, k => /^ram$/i.test(k) || /memoria\s*ram/i.test(k));
  const match = raw.match(/^(\d{1,3})\s*gb$/i);
  if (!match) return null;
  const gb = parseInt(match[1], 10);
  if (!RAM_ALLOWED_GB.has(gb)) return null;
  return gb + 'gb';
}

/** Extrae la familia de procesador de un producto (ej: "intel-core-i5"). */
function getProductProcessorValue(p) {
  if (!p || !PROCESSOR_FILTER_CATEGORIES.has(String(p.category || '').toLowerCase())) return null;
  const specProc = findSpecValue(p.specs, k => /^procesador$/i.test(k));
  const text = [specProc, p.name || ''].join(' ');
  for (const family of PROCESSOR_FAMILIES) {
    if (family.regex.test(text)) return family.id;
  }
  return null;
}

/** Extrae los tokens de almacenamiento de un producto (ej: ["512GB", "SSD"]). */
function getProductStorageValues(p) {
  if (!p || !STORAGE_FILTER_CATEGORIES.has(String(p.category || '').toLowerCase())) return [];
  const specs = p.specs || {};
  const tokens = new Set();
  const addCapacity = (raw) => {
    const match = String(raw || '').match(/(\d+(?:[.,]\d+)?)\s*(GB|TB)(?![A-Za-z/])/i);
    if (!match) return false;
    const cap = formatStorageCapacity(match[1], match[2]);
    if (!cap) return false;
    tokens.add(cap);
    return true;
  };

  let hasSpecStorage = false;
  Object.entries(specs).forEach(([key, value]) => {
    const k = String(key).trim().toLowerCase();
    const v = String(value || '');
    if (/^(ssd|hdd|almacenamiento|storage|disco|disco\s*duro)$/.test(k) || /disco\s*s[oó]lido/.test(k)) {
      if (addCapacity(v)) hasSpecStorage = true;
      if (/^(ssd|disco\s*s[oó]lido)$/.test(k)) tokens.add('SSD');
      if (/^hdd$/.test(k)) tokens.add('HDD');
      if (/\bnvme\b/i.test(v)) tokens.add('NVMe');
    }
  });

  // Tablets y unidades de almacenamiento suelen declarar la capacidad en el nombre.
  const category = String(p.category || '').toLowerCase();
  if (!hasSpecStorage && (category === 'almacenamiento' || category === 'tabletas')) {
    const name = String(p.name || '');
    if (addCapacity(name)) {
      if (/\bnvme\b/i.test(name)) tokens.add('NVMe');
      if (/disco\s*s[oó]lido|\bssd\b/i.test(name)) tokens.add('SSD');
      if (/disco\s*duro|\bhdd\b/i.test(name) && !/\bssd\b/i.test(name)) tokens.add('HDD');
    }
  }
  return [...tokens];
}

/** Extrae el tamaño de pantalla de un producto (ej: 15.6"). */
function getProductScreenSizeValue(p) {
  if (!p || !SCREEN_FILTER_CATEGORIES.has(String(p.category || '').toLowerCase())) return null;
  const specs = p.specs || {};
  let raw = '';
  Object.entries(specs).forEach(([key, value]) => {
    if (raw) return;
    const k = String(key).toLowerCase();
    if (/pantalla|tama[nñ]o|screen|size/.test(k)) {
      const v = String(value || '').trim();
      if (/^\d{1,3}(?:[.,]\d{1,2})?\s*(?:"|”|in\b|pulg)/i.test(v)) raw = v;
    }
  });

  const name = String(p.name || '');
  if (!raw) {
    // No tomar los últimos dígitos de una cifra mayor (ej. "120 PULGADAS" → 120", no 20").
    const quoted = name.match(/(?<![\d.,])(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:pulgadas?|"|”|\bin\b)/i);
    if (quoted) raw = quoted[0];
  }
  if (!raw) {
    // Monitores/tablets cuyo nombre indica la medida: "MODELO, 27 FHD", "MODELO, 27, QHD", "TAB, 8.7 HD".
    const commaSize = name.match(/,\s*(\d{1,2}(?:\.\d{1,2})?)\s*,?\s*(?=FHD|QHD|UHD|4K|HD\b|WUXGA|WLED|IPS|VA\b|TN\b|FAST|CURVO|PLANO|OLED|\d{3,4}\s*[xX×]\s*\d{3,4})/i);
    if (commaSize) raw = commaSize[1] + '"';
  }
  if (!raw) return null;

  const numMatch = raw.match(/\d+(?:[.,]\d+)?/);
  if (!numMatch) return null;
  const size = parseFloat(numMatch[0].replace(',', '.'));
  if (!Number.isFinite(size) || size < 5 || size > 120) return null;
  const label = Number.isInteger(size) ? String(size) : size.toFixed(1).replace(/\.0$/, '');
  return label + '"';
}

function getFilteredProducts() {
  const queryNorm = normalizeSearchText(state.search);
  const tokens = queryNorm ? getSearchTokens(queryNorm) : [];
  const scoreByProduct = new Map();
  let exactTierOnly = false;
  let bestScore = 0;

  // 1) Filtros base + búsqueda con puntuación
  let list = PRODUCTS.filter(p => {
    let matchSearch = true;
    if (queryNorm) {
      const score = scoreProductSearch(p, queryNorm, tokens);
      if (score <= 0) return false;
      scoreByProduct.set(p, score);
      bestScore = Math.max(bestScore, score);
      matchSearch = true;
    }

    const matchCat = state.category === 'all' || p.category === state.category;
    const matchBrand = state.brands.size === 0 || state.brands.has(p.brand);
    const matchPrice = p.price >= state.priceMin && p.price <= state.priceMax;
    const condition = p.condition || String(p.badge || '').toLowerCase();
    const matchCond = state.conditions.size === 0 || state.conditions.has(condition);
    const discount = (p.oldPrice && p.oldPrice > p.price) ? (p.oldPrice - p.price) / p.oldPrice : 0;
    const matchDiscount = discount * 100 >= state.minDiscount;
    
    // Filtros inteligentes: AND entre grupos, OR entre valores del mismo grupo.
    const matchRam = state.ram.size === 0 || state.ram.has(getProductRamValue(p));
    const matchProcessor = state.processor.size === 0 || state.processor.has(getProductProcessorValue(p));
    const matchStorage = state.storage.size === 0 || getProductStorageValues(p).some(v => state.storage.has(v));
    const matchScreen = state.screenSize.size === 0 || state.screenSize.has(getProductScreenSizeValue(p));
    
    return matchSearch && matchCat && matchBrand && matchPrice && matchCond && matchDiscount &&
      matchRam && matchProcessor && matchStorage && matchScreen;
  });

  // 2) Si hay una coincidencia exacta de ID/código/nombre, no mostrar ruido.
  if (queryNorm && bestScore >= 88000) {
    exactTierOnly = true;
    list = list.filter(p => (scoreByProduct.get(p) || 0) >= 88000);
  } else if (queryNorm && bestScore >= 82000) {
    // Título que empieza con la consulta: mantener ese grupo por delante,
    // pero sin eliminar coincidencias parciales útiles.
    list = list.slice();
  }

  // 3) Orden base elegido por el usuario
  switch (state.sort) {
  case 'variety': {
      // Agrupar por categoría, mezclar cada bucket con el seed de sesión
      // y luego intercalar. Estable durante la navegación; varía en cada recarga.
      const categoriesMap = new Map();
      list.forEach(p => {
        const cat = p.category || 'otros';
        if (!categoriesMap.has(cat)) categoriesMap.set(cat, []);
        categoriesMap.get(cat).push(p);
      });

      // Mezclar el orden de las categorías y los productos dentro de cada una
      let catKeys = shuffleArrayBySeed([...categoriesMap.keys()], SESSION_SHUFFLE_SEED);
      const shuffledMap = new Map();
      catKeys.forEach((cat, idx) => {
        // Seed ligeramente diferente por categoría para independencia
        shuffledMap.set(cat, shuffleArrayBySeed(categoriesMap.get(cat), SESSION_SHUFFLE_SEED + idx * 0.01));
      });

      const interleaved = [];
      let added = true;
      while (added) {
        added = false;
        for (const prods of shuffledMap.values()) {
          if (prods.length > 0) {
            interleaved.push(prods.shift());
            added = true;
          }
        }
      }
      list = interleaved;
      break;
    }
    case 'price-asc': list.sort((a, b) => a.price - b.price); break;
    case 'price-desc': list.sort((a, b) => b.price - a.price); break;
    case 'name': list.sort((a, b) => a.name.localeCompare(b.name)); break;
    default: list.sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0));
  }

  // 4) La relevancia manda cuando hay búsqueda (sort estable → respeta el orden elegido en empates).
  if (queryNorm) {
    list.sort((a, b) => {
      const diff = (scoreByProduct.get(b) || 0) - (scoreByProduct.get(a) || 0);
      if (diff) return diff;
      if (exactTierOnly) return 0;
      // Dentro de la misma relevancia, agotados al final.
      return (a.badge === 'agotado' ? 1 : 0) - (b.badge === 'agotado' ? 1 : 0);
    });
    return list;
  }

  // Empujar productos agotados al final
  list.sort((a, b) => {
    const aAgotado = a.badge === 'agotado' ? 1 : 0;
    const bAgotado = b.badge === 'agotado' ? 1 : 0;
    return aAgotado - bAgotado;
  });

  return list;
}

// ─── Tarjeta de producto (HTML compartido: render inicial + carga progresiva) ─
function productCardHTML(p, i) {
  const { badgeTexto } = getMarketingLayer(p);
  const hasDiscount = p.oldPrice && p.oldPrice > p.price;
  const discountPct = hasDiscount ? Math.round((1 - p.price / p.oldPrice) * 100) : 0;
  const saved = hasDiscount ? (p.oldPrice - p.price) : 0;
  const id = escapeAttr(p.id);
  const name = escapeHTML(p.name);
  const image = escapeAttr(resolveProductImage(p.image));
  const model = String((p.specs && (p.specs['Modelo'] || p.specs['Model'] || p.specs['Código Distribuidor'])) || '');
  const metaRaw = `ID ${p.id}${model ? ` · ${model}` : ''}`;
  const meta = escapeHTML(metaRaw);
  return `
    <article
      class="product-card ${p.badge === 'agotado' ? 'product-card-out-of-stock' : ''} ${state.category === 'celulares' ? 'cat-celulares' : ''}"
      role="button"
      tabindex="0"
      aria-label="Ver detalle de ${name}"
      data-id="${id}"
    >
      <div class="product-badges-wrap">
        ${badgeHTML(p.badge)}
        <span class="mktg-badge">${escapeHTML(badgeTexto)}</span>
      </div>
      <div class="product-img-wrap">
        <img src="${image}" alt="${name}" loading="lazy" decoding="async" width="400" height="400"
          onerror="handleProductImageError(this)" />
        <div class="product-overlay" aria-hidden="true">
          <span class="overlay-btn">Ver detalle</span>
        </div>
      </div>
      <div class="product-body">
        <div class="product-price-block">
          <div class="product-price">
            ${hasDiscount ? `<span class="discount-badge" aria-label="Descuento del ${discountPct}%">-${discountPct}%</span>` : ''}
            <span class="price-current">${formatPrice(p.price)}</span>
            ${hasDiscount ? `<span class="price-old">${formatPrice(p.oldPrice)}</span><span class="price-saving">Ahorras ${formatPrice(saved)}</span>` : ''}
          </div>
        </div>
        <h3 class="product-name" title="${name}">${name}</h3>
        <p class="product-brand">${escapeHTML(p.brand)}</p>
        <p class="product-meta" title="${escapeAttr(metaRaw)}">${meta}</p>
        <div class="card-actions">
          <a href="${escapeAttr(whatsappLink(p))}" target="_blank" rel="noopener noreferrer" class="btn-whatsapp-card" data-action="whatsapp" title="Consultar por WhatsApp" aria-label="Consultar ${name} por WhatsApp">💬 <span class="wa-label">Consultar</span></a>
          <button type="button" class="btn-add-quote" data-action="add" data-id="${id}" title="Añadir a cotización" aria-label="Añadir ${name} a la cotización">📋</button>
          <button type="button" class="btn-share-card" data-action="share" data-id="${id}" title="Compartir producto" aria-label="Compartir ${name}">🔗</button>
        </div>
      </div>
    </article>`;
}

// ─── Carga progresiva de productos (infinite scroll + botón "Cargar más") ────
const LOAD_MORE_STEP = 24;       // mismo lote de siempre: 24 tarjetas
let loadMoreObserver = null;     // IntersectionObserver del botón / sentinel
let loadMoreBusy = false;        // evita peticiones simultáneas / duplicados

function loadMoreWrapHTML(remaining) {
  if (remaining <= 0) return '';
  return `
    <div class="load-more-wrap" style="grid-column:1/-1;text-align:center;padding:24px 0;">
      <button class="btn-load-more" id="btn-load-more" type="button">Cargar más (${remaining} restantes)</button>
    </div>`;
}

function updateLoadMoreButton(total) {
  const wrap = document.querySelector('#products-grid .load-more-wrap');
  const btn = document.getElementById('btn-load-more');
  const remaining = total - state.renderLimit;
  if (remaining <= 0) { if (wrap) wrap.remove(); removeLoadMoreObserver(); return; }
  if (btn) btn.textContent = `Cargar más (${remaining} restantes)`;
}

function removeLoadMoreObserver() {
  if (loadMoreObserver) { loadMoreObserver.disconnect(); loadMoreObserver = null; }
}

/** Añade el siguiente lote de tarjetas SIN re-renderizar la cuadrícula
 *  (no se pisan las imágenes ya cargadas ni se reinician las animaciones). */
function appendMoreProducts() {
  const grid = document.getElementById('products-grid');
  if (!grid || loadMoreBusy) return;

  const list = state.currentList || getFilteredProducts();
  if (state.renderLimit >= list.length) { updateLoadMoreButton(list.length); return; }

  loadMoreBusy = true;
  try {
    const from = state.renderLimit;
    const to = Math.min(from + LOAD_MORE_STEP, list.length);
    const wrap = grid.querySelector('.load-more-wrap');
    const frag = document.createElement('div');
    frag.innerHTML = list.slice(from, to).map((p, i) => productCardHTML(p, from + i)).join('');
    const nodes = Array.from(frag.children);
    nodes.forEach(node => {
      if (wrap && wrap.parentNode === grid) grid.insertBefore(node, wrap);
      else grid.appendChild(node);
    });
    bindProductCardEvents(grid);      // solo enlaza las tarjetas nuevas
    state.renderLimit = to;
    updateLoadMoreButton(list.length);
    observeScrollReveal();            // aplica el reveal a las tarjetas recién añadidas
  } finally {
    loadMoreBusy = false;
  }
}

function setupLoadMoreObserver() {
  removeLoadMoreObserver();
  const btn = document.getElementById('btn-load-more');
  if (!btn) return;
  btn.addEventListener('click', () => appendMoreProducts());
  if (!('IntersectionObserver' in window)) return; // sin soporte: queda el botón
  loadMoreObserver = new IntersectionObserver((entries) => {
    if (entries.some(e => e.isIntersecting)) appendMoreProducts();
  }, { rootMargin: '800px 0px' });   // precarga ~800px antes de llegar al botón
  loadMoreObserver.observe(btn);
}

// ─── Renderizar cuadrícula de productos ──────────────────────────────────────
function renderProducts() {
  const grid = document.getElementById('products-grid');
  const countEl = document.getElementById('products-count');
  const list = getFilteredProducts();
  renderFilterPills();
  const mainEl = document.getElementById('catalogo');
  if (mainEl) {
    if (state.category === 'celulares') {
      mainEl.classList.add('cat-celulares-view');
    } else {
      mainEl.classList.remove('cat-celulares-view');
    }
  }

  // Reiniciar paginacion cuando cambian los filtros
  const signature = [
    state.search, state.category,
    [...state.brands].join(','), [...state.conditions].join(','),
    state.minDiscount, state.priceMin, state.priceMax, state.sort,
    [...state.ram].join(','), [...state.processor].join(','),
    [...state.storage].join(','), [...state.screenSize].join(',')
  ].join('|');
  if (signature !== state.filterSignature) {
    state.filterSignature = signature;
    state.renderLimit = 24;
  }

  if (countEl) {
    const query = state.search.trim();
    const suffix = query ? ` para “${escapeHTML(query)}”` : '';
    countEl.innerHTML = `<strong>${list.length}</strong> producto${list.length !== 1 ? 's' : ''} encontrado${list.length !== 1 ? 's' : ''}${suffix}`;
  }

  if (!grid) return;

  if (list.length === 0) {
    const query = state.search.trim();
    const queryLabel = query ? `“${escapeHTML(query)}”` : '';
    state.currentList = [];
    removeLoadMoreObserver();
    grid.innerHTML = `
      <div class="no-results" style="grid-column:1/-1;text-align:center;padding:48px 20px;">
        <div class="no-results-icon" aria-hidden="true">🔍</div>
        <h3>${query ? `Sin resultados para <span class="no-results-query">${queryLabel}</span>` : 'No encontramos productos'}</h3>
        <p>${query
          ? 'Revisa la escritura o busca por ID, marca, modelo o código. También puedes probar con menos palabras.'
          : 'Intenta cambiar los filtros o la búsqueda.'}</p>
        ${query ? '<button type="button" class="btn-clear-search">Limpiar búsqueda</button>' : ''}
      </div>`;
    return;
  }

  const visible = list.slice(0, state.renderLimit);
  state.currentList = list; // lista vigente para appendMoreProducts()

  grid.innerHTML = visible.map((p, i) => productCardHTML(p, i)).join('')
    + loadMoreWrapHTML(list.length - visible.length);

  setupLoadMoreObserver();

  bindProductCardEvents(grid);

  observeScrollReveal();
}

/** Enlaza los eventos de las tarjetas; idempotente (marca data-bound). */
function bindProductCardEvents(grid) {
  grid.querySelectorAll('.product-card:not([data-bound])').forEach(card => {
    card.dataset.bound = '1';
    card.addEventListener('click', (event) => {
      const actionEl = event.target.closest('[data-action]');
      if (actionEl && card.contains(actionEl)) {
        const action = actionEl.dataset.action;
        if (action === 'add') {
          event.preventDefault();
          event.stopPropagation();
          addToQuotation(actionEl.dataset.id);
          openQuotationDrawer();
          return;
        }
        if (action === 'share') {
          event.preventDefault();
          event.stopPropagation();
          shareProduct(actionEl.dataset.id, event);
          return;
        }
        if (action === 'whatsapp') {
          event.stopPropagation();
          return;
        }
        return;
      }
      openModal(card.dataset.id);
    });
    card.addEventListener('keydown', e => {
      // Solo el foco en la tarjeta abre el modal; Enter/Espacio en
      // botones o enlaces internos debe conservar su acción nativa.
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openModal(card.dataset.id); }
    });
  });
}

// ─── Renderizar Ofertas Especiales (Carrusel) ──────────────────────────────
let offersAutoScrollTimer = null;

function renderOffers() {
  const section = document.getElementById('offers-section');
  const grid = document.getElementById('offers-grid');
  if (!section || !grid) return;

  // Ofertas reales: excluir las etiqueta 'agotado'
  // (mostramos TODAS las ofertas, sin filtro de mínimo discount,
  //  para cubrir el catálogo completo de 607 productos / 154 ofertas)
  const OFFER_MIN_DISCOUNT = 0; // antes 0.15; ahora 0 = mostrar todas
  let offers = PRODUCTS.filter(p => {
    if (p.badge === 'agotado') return false;
    // Mostrar todas las que tienen badge sale/hot, o precio con o sin descuento
    if (p.badge === 'sale' || p.badge === 'hot') return true;
    if (p.oldPrice && p.oldPrice > p.price) {
      const discount = (p.oldPrice - p.price) / p.oldPrice;
      return discount >= OFFER_MIN_DISCOUNT; // 0 = siempre true
    }
    // Si no tiene badge ni oldPrice, también mostramos (productos simples)
    return true;
  });
  if (offers.length < 4) {
    const extra = PRODUCTS.filter(p => p.featured && p.badge !== 'agotado' && !offers.some(o => o.id === p.id));
    offers = [...offers, ...extra];
  }

  if (offers.length === 0) {
    section.style.display = 'none';
    return;
  }

  section.style.display = 'block';

  // Cover Flow: TODAS las ofertas, en orden aleatorio en cada render
  // (así el carrusel no siempre empieza igual ni repite la misma muestra corta)
  const shuffledOffers = offers.slice();
  for (let i = shuffledOffers.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffledOffers[i], shuffledOffers[j]] = [shuffledOffers[j], shuffledOffers[i]];
  }
  const visibleOffers = (shuffledOffers && shuffledOffers.length) ? shuffledOffers.slice(0, 154) : [];

  grid.innerHTML = visibleOffers.map((p, i) => {
    const hasOfferDiscount = p.oldPrice && p.oldPrice > p.price;
    const offerPct = hasOfferDiscount ? Math.round((1 - p.price / p.oldPrice) * 100) : 0;
    const offerSaved = hasOfferDiscount ? (p.oldPrice - p.price) : 0;
    const id = escapeAttr(p.id);
    const name = escapeHTML(p.name);
    const image = escapeAttr(resolveProductImage(p.image));
    return `
    <article
      class="product-card offer-card ${state.category === 'celulares' ? 'cat-celulares' : ''}"
      role="button"
      tabindex="0"
      aria-label="Ver oferta de ${name}"
      data-id="${id}"
    >
      <div class="product-badges-wrap">
        ${badgeHTML(p.badge || 'sale')}
      </div>
      <div class="product-img-wrap">
        <img src="${OFFER_IMG_PLACEHOLDER}" data-src="${image}" alt="${name}" decoding="async" width="400" height="400"
          onerror="handleProductImageError(this)" />
        <div class="product-overlay" aria-hidden="true">
          <span class="overlay-btn">Ver oferta</span>
        </div>
      </div>
      <div class="product-body">
        <div class="product-price-block">
          <div class="product-price">
            ${hasOfferDiscount ? `<span class="discount-badge" aria-label="Descuento del ${offerPct}%">-${offerPct}%</span>` : ''}
            <span class="price-current">${formatPrice(p.price)}</span>
            ${hasOfferDiscount ? `<span class="price-old">${formatPrice(p.oldPrice)}</span><span class="price-saving">Ahorras ${formatPrice(offerSaved)}</span>` : ''}
          </div>
        </div>
        <h3 class="product-name" title="${name}">${name}</h3>
        <p class="product-brand">${escapeHTML(p.brand)}</p>
        <div class="card-actions">
          <a href="${escapeAttr(whatsappLink(p))}" target="_blank" rel="noopener noreferrer" class="btn-whatsapp-card" data-action="whatsapp" title="Consultar por WhatsApp" aria-label="Consultar ${name} por WhatsApp">💬 <span class="wa-label">Consultar</span></a>
          <button type="button" class="btn-add-quote" data-action="add" data-id="${id}" title="Añadir a cotización" aria-label="Añadir ${name} a la cotización">📋</button>
          <button type="button" class="btn-share-card" data-action="share" data-id="${id}" title="Compartir producto" aria-label="Compartir ${name}">🔗</button>
        </div>
      </div>
    </article>
  `;
  }).join('');

  // (El botón "Ver más ofertas" ya no existe: el Cover Flow usa todas)
  grid.querySelectorAll('.product-card').forEach(card => {
    card.addEventListener('click', (event) => {
      const actionEl = event.target.closest('[data-action]');
      if (actionEl && card.contains(actionEl)) {
        const action = actionEl.dataset.action;
        if (action === 'add') { event.preventDefault(); event.stopPropagation(); addToQuotation(actionEl.dataset.id); openQuotationDrawer(); return; }
        if (action === 'share') { event.preventDefault(); event.stopPropagation(); shareProduct(actionEl.dataset.id, event); return; }
        if (action === 'whatsapp') { event.stopPropagation(); return; }
      }
      // Cover Flow: solo la carátula central abre el modal;
      // clic en una lateral primero la centra (lo gestiona initOffersCarousel)
      if (card.dataset.justCentered) {
        delete card.dataset.justCentered;
        return; // el tap que centró la carátula no debe abrir el modal
      }
      if (card.classList.contains('is-center')) {
        openModal(card.dataset.id);
      }
    });
  });

  initOffersCarousel(grid);
}

function initOffersCarousel(grid) {
  if (!grid) return;
  const cards = Array.from(grid.querySelectorAll('.offer-card'));
  if (cards.length === 0) return;

  const prevBtn = document.getElementById('offers-prev-btn');
  const nextBtn = document.getElementById('offers-next-btn');
  const dotsContainer = document.getElementById('offers-dots');
  const section = document.getElementById('offers-section');

  const total = cards.length;
  // Arranque en una posición aleatoria (el orden de ofertas ya viene mezclado)
  let activeIndex = Math.floor(Math.random() * total);
  let autoTimer = null;
  let hoverPaused = false;
  const prefersReducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const AUTO_MS = 3400;

  // ── Distribución Cover Flow ────────────────────────────────
  // Con 154 carátulas, reescribir transform/opacity de todas en cada
  // avance es costoso. Solo las cercanas al centro reciben cálculo;
  // las lejanas se ocultan una vez y se saltan hasta que vuelven.
  const NEAR_RANGE = 5;
  function layoutCards() {
    cards.forEach((card, i) => {
      const offset = i - activeIndex;
      const abs = Math.abs(offset);
      const sign = offset < 0 ? -1 : 1;

      if (abs > NEAR_RANGE) {
        if (!card.classList.contains('is-offscreen')) {
          card.classList.add('is-offscreen');
          card.classList.remove('is-center', 'is-near');
          card.style.opacity = '0';
          card.style.zIndex = '0';
          card.style.pointerEvents = 'none';
        }
        return;
      }
      card.classList.remove('is-offscreen');
      card.classList.toggle('is-center', offset === 0);

      if (abs === 0) {
        card.style.opacity = '1';
        card.style.zIndex = String(50);
        card.style.pointerEvents = 'auto';
        card.style.transform = 'translateX(0) translateZ(70px) rotateY(0deg) scale(1)';
      } else if (abs === 1) {
        card.style.opacity = '1';
        card.style.zIndex = String(40);
        card.style.pointerEvents = 'auto';
        card.style.transform =
          `translateX(${sign * 185}px) translateZ(-60px) rotateY(${sign * -58}deg) scale(.82)`;
      } else if (abs === 2) {
        card.style.opacity = '.85';
        card.style.zIndex = String(30);
        card.style.pointerEvents = 'auto';
        card.style.transform =
          `translateX(${sign * 325}px) translateZ(-150px) rotateY(${sign * -63}deg) scale(.68)`;
      } else if (abs === 3) {
        card.style.opacity = '.55';
        card.style.zIndex = String(20);
        card.style.pointerEvents = 'auto';
        card.style.transform =
          `translateX(${sign * 440}px) translateZ(-240px) rotateY(${sign * -66}deg) scale(.56)`;
      } else if (abs === 4) {
        card.style.opacity = '.3';
        card.style.zIndex = String(10);
        card.style.pointerEvents = 'none';
        card.style.transform =
          `translateX(${sign * 540}px) translateZ(-330px) rotateY(${sign * -68}deg) scale(.48)`;
      } else {
        card.style.opacity = '0';
        card.style.zIndex = '0';
        card.style.pointerEvents = 'none';
        card.style.transform =
          `translateX(${sign * 620}px) translateZ(-420px) rotateY(${sign * -70}deg) scale(.4)`;
      }
    });
    updateDots();
    updateCounter();
    syncImages();
  }

  // ── Carga diferida de imágenes del carrusel ─────────────────
  // En móvil, 154 carátulas cargando a la vez agotan memoria y hacen
  // lenta la página. Solo se activan las imágenes cercanas al centro;
  // el resto espera un placeholder de 1px.
  function syncImages() {
    cards.forEach((card, i) => {
      const img = card.querySelector('img');
      if (!img) return;
      const abs = Math.abs(i - activeIndex);
      card.classList.toggle('is-near', abs <= 2);
      card.classList.toggle('is-far', abs > 4);
      // Liberar memoria de carátulas ya ocultas y recargarlas al volver.
      if (abs > 4) {
        if (img.dataset.loaded && img.src !== OFFER_IMG_PLACEHOLDER) {
          img.src = OFFER_IMG_PLACEHOLDER;
          delete img.dataset.loaded;
        }
        return;
      }
      if (img.dataset.loaded || img.dataset.broken) return; // ya activada o fallback onerror
      if (img.dataset.src) {
        img.src = img.dataset.src;
        img.dataset.loaded = '1';
      }
    });
  }

  // ── Contador de posición (N / total) ────────────────────────
  // Con 154 carátulas y sin dots, el contador muestra que el carrusel
  // sí recorre todas las ofertas (ciclo completo ≈ 8.7 min a 3.4 s c/u).
  function updateCounter() {
    const counter = document.getElementById('offers-counter');
    if (!counter) return;
    if (total > 16) {
      counter.style.display = '';
      counter.textContent = (activeIndex + 1) + ' / ' + total;
    } else {
      counter.style.display = 'none';
    }
  }

  function updateDots() {
    if (!dotsContainer) return;
    dotsContainer.querySelectorAll('.dot-propuesta').forEach((d, i) => {
      d.classList.toggle('active', i === activeIndex);
    });
  }

  function setActive(i) {
    activeIndex = ((i % total) + total) % total;
    layoutCards();
  }

  function goNext() { setActive(activeIndex + 1); }
  function goPrev() { setActive(activeIndex - 1); }

  // ── Dots ────────────────────────────────────────────────────
  // Con muchas carátulas los dots dejan de ser útiles: solo flechas.
  if (dotsContainer) {
    if (total > 16) {
      dotsContainer.style.display = 'none';
    } else {
      dotsContainer.innerHTML = '';
      cards.forEach((_, i) => {
        const dot = document.createElement('button');
        dot.className = 'dot-propuesta' + (i === activeIndex ? ' active' : '');
        dot.setAttribute('aria-label', 'Oferta ' + (i + 1) + ' de ' + total);
        dot.addEventListener('click', () => { setActive(i); restartAuto(); });
        dotsContainer.appendChild(dot);
      });
    }
  }

  // ── Flechas ─────────────────────────────────────────────────
  if (prevBtn) prevBtn.addEventListener('click', () => { goPrev(); restartAuto(); });
  if (nextBtn) nextBtn.addEventListener('click', () => { goNext(); restartAuto(); });

  // ── Auto-avance con Cover Flow ──────────────────────────────
  function startAuto() {
    stopAuto();
    autoTimer = setInterval(() => {
      if (!hoverPaused && section && section.style.display !== 'none') goNext();
    }, AUTO_MS);
  }
  function stopAuto() {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  }
  function restartAuto() { startAuto(); }

  grid.addEventListener('mouseenter', () => { hoverPaused = true; });
  grid.addEventListener('mouseleave', () => { hoverPaused = false; });
  if (section) {
    section.addEventListener('mouseenter', () => { hoverPaused = true; });
    section.addEventListener('mouseleave', () => { hoverPaused = false; });
  }

  // ── Hover lateral centra la carátula (efecto interactivo) ───
  cards.forEach((card, i) => {
    card.addEventListener('mouseenter', () => {
      if (i !== activeIndex) {
        setActive(i);
        // Marca temporal: el tap que provocó este centrado no debe
        // abrir el modal (en móvil el click llega tras el mouseenter).
        card.dataset.justCentered = '1';
        setTimeout(() => { delete card.dataset.justCentered; }, 450);
      }
    });
  });

  // ── Touch swipe ─────────────────────────────────────────────
  let touchStartX = 0;
  grid.addEventListener('touchstart', (e) => {
    touchStartX = e.changedTouches[0].screenX;
    hoverPaused = true;
  }, { passive: true });
  grid.addEventListener('touchend', (e) => {
    const diff = touchStartX - e.changedTouches[0].screenX;
    if (Math.abs(diff) > 30) {
      if (diff > 0) goNext(); else goPrev();
    }
    hoverPaused = false;
    restartAuto();
  }, { passive: true });

  // ── Teclado ─────────────────────────────────────────────────
  grid.setAttribute('tabindex', '0');
  grid.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { goPrev(); restartAuto(); }
    if (e.key === 'ArrowRight') { goNext(); restartAuto(); }
  });

  // ── Init ────────────────────────────────────────────────────
  layoutCards();
  if (!prefersReducedMotion) startAuto();
}

// ─── Renderizar Filtros de Marca ───────────────────────────────
// Placeholder 1px transparente: el Cover Flow activa las imágenes reales
// solo cuando la carátula está cerca del centro (rendimiento móvil).
const OFFER_IMG_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

function renderBrandFilters() {
  const container = document.getElementById('brand-filters');
  if (!container) return;

  const marcas = getAllBrands();
  const counts = {};
  PRODUCTS.forEach(p => { if (p.brand) counts[p.brand] = (counts[p.brand] || 0) + 1; });

  // Top 8 marcas más frecuentes (vista compacta)
  const top8 = marcas.slice(0, 8);

  // Determinar si estamos mostrando todas
  const mostrandoTodas = container.dataset.mostrando === 'todos';

  // Pills reutilizables
  const pill = b => `
    <label class="brand-option-propuesta ${state.brands.has(b) ? 'active' : ''}" data-brand="${escapeAttr(b)}">
      ${escapeHTML(b)}
      <span class="brand-count">${counts[b] || 0}</span>
    </label>`;

  let html = '';

  if (mostrandoTodas) {
    // ── Vista completa: marcas agrupadas por su categoría principal ──
    // Cada marca se ubica en la categoría donde tiene más productos,
    // así el usuario piensa "quiero una laptop" y ahí ve sus marcas.
    const brandCatCount = {};
    PRODUCTS.forEach(p => {
      if (!p.brand || !p.category) return;
      const key = p.brand + '|' + p.category;
      brandCatCount[key] = (brandCatCount[key] || 0) + 1;
    });
    const primaryCat = {};
    marcas.forEach(b => {
      let best = null, bestN = 0;
      CATEGORIES.forEach(c => {
        if (c.id === 'all') return;
        const n = brandCatCount[b + '|' + c.id] || 0;
        if (n > bestN) { bestN = n; best = c.id; }
      });
      primaryCat[b] = best;
    });

    const grupos = [];
    CATEGORIES.forEach(c => {
      if (c.id === 'all') return;
      const enCat = marcas.filter(b => primaryCat[b] === c.id); // getAllBrands() ya viene ordenado
      if (enCat.length) grupos.push({ cat: c, marcas: enCat });
    });
    const otras = marcas.filter(b => !primaryCat[b]);
    if (otras.length) grupos.push({ cat: { id: 'otros', label: 'Otras marcas', icon: '🏷️' }, marcas: otras });

    html = `
      <div class="brand-search-wrap">
        <input type="text" id="brand-search" class="brand-search" placeholder="🔍 Buscar marca…" autocomplete="off" />
      </div>
    ` + grupos.map(g => `
      <div class="brand-group" data-group="${g.cat.id}">
        <div class="brand-group-title">
          <span class="brand-group-icon">${g.cat.icon}</span>
          <span class="brand-group-name">${escapeHTML(g.cat.label)}</span>
          <span class="brand-group-count">${g.marcas.length} marca${g.marcas.length !== 1 ? 's' : ''}</span>
        </div>
        <div class="brand-group-pills">
          ${g.marcas.map(pill).join('')}
        </div>
      </div>
    `).join('') + `
      <div class="brand-search-empty" style="display:none;">No se encontró ninguna marca con ese nombre</div>
    `;
  } else {
    // Mostrar top 8 marcas
    html = `<div class="brand-group-pills">${top8.map(pill).join('')}</div>`;
  }

  container.innerHTML = html;

  // Botón "Ver todas / Ver top 8"
  const verTodasBtn = document.getElementById('ver-todas');
  if (verTodasBtn) {
    verTodasBtn.textContent = mostrandoTodas ? 'Ver top 8 marcas' : `Ver todas las marcas (${marcas.length})`;
  }

  // Buscador de marca: filtra pills en vivo sin re-render
  const searchInput = document.getElementById('brand-search');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      let anyVisible = false;
      container.querySelectorAll('.brand-group').forEach(group => {
        let visiblesEnGrupo = 0;
        group.querySelectorAll('.brand-option-propuesta').forEach(p => {
          const brand = (p.dataset.brand || '').toLowerCase();
          const match = !q || brand.includes(q);
          p.style.display = match ? '' : 'none';
          if (match) visiblesEnGrupo++;
        });
        group.style.display = visiblesEnGrupo ? '' : 'none';
        if (visiblesEnGrupo) anyVisible = true;
      });
      const empty = container.querySelector('.brand-search-empty');
      if (empty) empty.style.display = anyVisible ? 'none' : 'block';
    });
  }

  // Re-attach event listeners
  container.querySelectorAll('.brand-option-propuesta').forEach(opt => {
    opt.addEventListener('click', () => {
      const brand = opt.dataset.brand;
      if (state.brands.has(brand)) {
        state.brands.delete(brand);
        opt.classList.remove('active');
      } else {
        state.brands.add(brand);
        opt.classList.add('active');
      }
      renderProducts();
    });
  });
}


// ─── Modal con Visualizador 3D <model-viewer>, Rating y Visitas ──────────────
function openModal(id) {
  const p = PRODUCTS.find(x => String(x.id) === String(id));
  if (!p) return;

  // Obtener datos de marketing
  const { badgeTexto, beneficioLlave } = getMarketingLayer(p);

  const specsHTML = Object.entries(p.specs || {}).map(([k, v]) => `
    <div class="modal-spec-row">
      <span class="modal-spec-key">${escapeHTML(k)}</span>
      <span class="modal-spec-val">${escapeHTML(v)}</span>
    </div>
  `).join('');

  const visualHTML = `
    <div class="modal-img-wrap">
      <img src="${escapeAttr(resolveProductImage(p.image))}" alt="${escapeHTML(p.name)}" loading="lazy" decoding="async" onerror="handleProductImageError(this)" />
    </div>
  `;

  const tagsHTML = (p.tags && p.tags.length)
    ? `<p style="font-size:0.8rem;color:var(--text-muted);margin-bottom:8px;">${p.tags.map(escapeHTML).join(' · ')}</p>`
    : '';

  const modelRaw = String((p.specs && (p.specs['Modelo'] || p.specs['Model'] || p.specs['Código Distribuidor'])) || '');
  const metaRaw = `ID ${p.id}${modelRaw ? ` · ${modelRaw}` : ''}`;

  const descHTML = p.description
    ? `<div style="margin-top:14px;">
        <p class="modal-specs-title">Descripción</p>
        <p class="modal-description">${escapeHTML(p.description).replace(/\n/g, '<br>')}</p>
      </div>`
    : '';

  document.getElementById('modal-content').innerHTML = `
    <header class="modal-header">
      <div>
        <span class="mktg-badge mktg-badge-modal">${escapeHTML(badgeTexto)}</span>
      </div>
      <button class="modal-close" id="modal-close-btn" aria-label="Cerrar">&times;</button>
    </header>
    <div class="modal-body">
      ${visualHTML}
      <div class="modal-info">
        <p class="modal-brand">${escapeHTML(p.brand)}</p>
        <h2 class="modal-name">${escapeHTML(p.name)}</h2>
        <p class="modal-meta">${escapeHTML(metaRaw)}</p>
        ${tagsHTML}

        <div class="modal-price-block">
          <span class="modal-price">${formatPrice(p.price)}</span>
          <span style="font-size:0.78rem;color:var(--text-muted);margin-left:6px;">(IGV Incluido)</span>
          ${p.oldPrice && p.oldPrice > p.price ? `<span class="modal-price-old">${formatPrice(p.oldPrice)}</span><span class="price-saving">Ahorras ${formatPrice(p.oldPrice - p.price)} (-${Math.round((1 - p.price / p.oldPrice) * 100)}%)</span>` : ''}
        </div>

        <div class="modal-benefit-box">
          <span class="modal-benefit-icon">💡</span>
          <span class="modal-benefit-text">${escapeHTML(beneficioLlave)}</span>
        </div>

        ${specsHTML ? `<div style="margin-top:14px;">
          <p class="modal-specs-title">Especificaciones Técnicas</p>
          <div class="modal-specs-list">${specsHTML}</div>
        </div>` : ''}
        ${descHTML}

        ${renderProductActionsPill(p, true)}
      </div>
    </div>
  `;

  // Actualizar hash de forma silenciosa sin disparar hashchange
  history.replaceState(null, document.title, `#producto-${encodeURIComponent(p.id)}`);

  const overlayEl = document.getElementById('modal-overlay');
  overlayEl.classList.add('active');
  overlayEl.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  window.__modalLastFocus = document.activeElement;

  document.getElementById('modal-close-btn').addEventListener('click', closeModal);
  const addQuoteBtn = document.getElementById('modal-add-quote-btn');
  if (addQuoteBtn) addQuoteBtn.addEventListener('click', () => {
    addToQuotation(p.id);
    closeModal();
    openQuotationDrawer();
  });
  const shareBtn = document.getElementById('modal-share-btn');
  if (shareBtn) shareBtn.addEventListener('click', (e) => { e.preventDefault(); shareProduct(p.id, e); });

  // Trampa de foco: Tab/Shift+Tab permanece dentro del diálogo.
  if (window.__modalTrap) document.removeEventListener('keydown', window.__modalTrap);
  window.__modalTrap = (e) => {
    if (e.key !== 'Tab' || !overlayEl.classList.contains('active')) return;
    const focusables = overlayEl.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  document.addEventListener('keydown', window.__modalTrap);

  const modalClose = document.getElementById('modal-close-btn');
  if (modalClose) {
    // Esperar al siguiente frame: el overlay pasa de visibility:hidden a
    // visible y algunos navegadores ignoran focus() en ese mismo tick.
    setTimeout(() => {
      if (overlayEl.classList.contains('active')) modalClose.focus();
    }, 40);
  }
}

function closeModal() {
  const overlayEl = document.getElementById('modal-overlay');
  if (!overlayEl.classList.contains('active') && overlayEl.getAttribute('aria-hidden') === 'true') return;
  overlayEl.classList.remove('active');
  overlayEl.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
  if (window.__modalTrap) {
    document.removeEventListener('keydown', window.__modalTrap);
    window.__modalTrap = null;
  }
  // Limpiar el hash de la URL si era de este producto
  if (window.location.hash.startsWith('#producto-')) {
    history.replaceState(null, document.title, window.location.pathname + window.location.search);
  }
  if (window.__modalLastFocus && typeof window.__modalLastFocus.focus === 'function') {
    window.__modalLastFocus.focus();
    window.__modalLastFocus = null;
  }
}

// ─── 10 Categorías Principales ───────────────────────────────────────────
const CATEGORIES = [
  { id: 'all',            label: 'Todos',          icon: '🛍️' },
  { id: 'laptops',        label: 'Laptops',         icon: '💻' },
  { id: 'celulares',      label: 'Celulares',       icon: '📱' },
  { id: 'impresoras',     label: 'Impresoras',      icon: '🖨️' },
  { id: 'componentes',    label: 'Componentes',     icon: '⚙️' },
  { id: 'almacenamiento', label: 'Almacenamiento',  icon: '💾' },
  { id: 'monitores',      label: 'Monitores',       icon: '🖥️' },
  { id: 'tabletas',       label: 'Tabletas',        icon: '📟' },
  { id: 'redes',          label: 'Redes',           icon: '📡' },
  { id: 'software',       label: 'Software',        icon: '💿' },
  { id: 'perifericos',    label: 'Periféricos',     icon: '🖱️' },
];

function renderCategoryPills() {
  const container = document.getElementById('category-pills');
  if (!container) return;

  // Actualizar título de categoría y mensaje promocional
  const titleEl = document.getElementById('category-display-title');
  const promoEl = document.getElementById('category-promo-message');
  const cat = CATEGORIES.find(c => c.id === state.category);

  if (titleEl) {
    titleEl.textContent = cat ? cat.label : 'Todos';
  }

  if (promoEl) {
    // La promoción grande se retira de la parte superior para evitar
    // que quede fuera de vista al entrar en Celulares. Se integra de forma
    // compacta junto al ordenamiento en el encabezado del catálogo.
    promoEl.style.display = 'none';
    promoEl.innerHTML = '';
  }

  const claroCompact = document.getElementById('claro-promo-compact');
  if (claroCompact) {
    if (state.category === 'celulares') {
      claroCompact.innerHTML = `
        <span class="claro-promo-compact-badge">RENUEVA TU EQUIPO CON CLARO</span>
        <span class="claro-promo-compact-text">Tu próximo celular puede estar más cerca · Renovación exclusiva en planes desde S/69.90.</span>
        <span class="claro-promo-compact-disclaimer">Equipos sujetos a evaluación, elegibilidad y condiciones comerciales de Claro.</span>
        <a href="https://wa.me/51918394348" target="_blank" rel="noopener noreferrer" class="claro-promo-compact-cta">Consulta si calificas</a>
      `;
      claroCompact.style.display = 'flex';
    } else {
      claroCompact.style.display = 'none';
      claroCompact.innerHTML = '';
    }
  }

  container.innerHTML = CATEGORIES.map(c => `
    <button class="cat-pill ${state.category === c.id ? 'active' : ''}"
      data-cat="${c.id}" aria-pressed="${state.category === c.id}">
      <span class="cat-icon">${c.icon}</span>
      ${c.label}
    </button>
  `).join('');

  container.querySelectorAll('.cat-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      state.category = pill.dataset.cat;
      renderCategoryPills();
      renderDropdownCategories();
      renderProducts();

      // Scroll automático al catálogo de productos con offset para Navbar y Categorías Sticky
      const catalogSection = document.getElementById('catalogo') ||
                             document.getElementById('products-grid');
      if (catalogSection) {
        const offset = 104; // navbar + categories-bar sticky
        const top = catalogSection.getBoundingClientRect().top + window.scrollY - offset;
        window.scrollTo({ top, behavior: 'smooth' });
      }
    });
  });
}

function renderDropdownCategories() {
  const container = document.getElementById('logo-dropdown-categories');
  if (!container) return;

  container.innerHTML = CATEGORIES.map(c => `
    <button type="button" class="logo-dropdown-cat-item ${state.category === c.id ? 'active' : ''}" data-cat="${c.id}">
      <span class="dropdown-cat-icon">${c.icon}</span>
      <span class="dropdown-cat-label">${c.label}</span>
    </button>
  `).join('');

  container.querySelectorAll('.logo-dropdown-cat-item').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      state.category = btn.dataset.cat;
      renderCategoryPills();
      renderDropdownCategories();
      renderProducts();

      // Cerrar menú desplegable
      const logoDropdown = document.getElementById('logo-dropdown');
      const logoWrap = document.getElementById('nav-logo-wrap');
      const logoBtn = document.getElementById('nav-logo-btn');
      if (logoDropdown) logoDropdown.classList.remove('active');
      if (logoWrap) logoWrap.classList.remove('active');
      if (logoBtn) logoBtn.setAttribute('aria-expanded', 'false');

      scrollToCatalog();
    });
  });
}

// ═════════════════════════════════════════════════════════════
// MÓDULO DE COTIZACIÓN Y EXPORTACIÓN DE PROFORMA PDF
// ═════════════════════════════════════════════════════════════

function saveQuotation() {
  storageSet(QUOTATION_STORAGE_KEY, JSON.stringify(quotation));
  updateQuotationUI();
}

function addToQuotation(productId) {
  const p = PRODUCTS.find(x => String(x.id) === String(productId));
  if (!p) return;

  const existing = quotation.find(item => String(item.id) === String(productId));
  if (existing) {
    existing.qty += 1;
  } else {
    quotation.push({
      id: p.id,
      name: p.name,
      brand: p.brand,
      price: p.price,
      image: p.image,
      category: p.category,
      qty: 1
    });
  }
  saveQuotation();
}

function updateQuotationQty(productId, delta) {
  const item = quotation.find(x => String(x.id) === String(productId));
  if (!item) return;

  item.qty += delta;
  if (item.qty <= 0) {
    quotation = quotation.filter(x => String(x.id) !== String(productId));
  }
  saveQuotation();
}

function removeFromQuotation(productId) {
  quotation = quotation.filter(x => String(x.id) !== String(productId));
  saveQuotation();
}

function clearQuotation() {
  if (quotation.length === 0) return;
  if (!window.confirm('¿Vaciar la cotización completa?')) return;
  quotation = [];
  saveQuotation();
}

function getQuotationTotals() {
  const total = quotation.reduce((acc, item) => acc + (item.price * item.qty), 0);
  const subtotal = total / 1.18; // Base Imponible (Op. Gravada)
  const igv = total - subtotal;   // IGV (18%)
  return { total, subtotal, igv };
}

function updateQuotationUI() {
  const count = quotation.reduce((acc, item) => acc + item.qty, 0);
  
  const badgeNav = document.getElementById('quote-badge-count');
  if (badgeNav) badgeNav.textContent = count;
  const badgeFab = document.getElementById('quote-fab-count');
  if (badgeFab) badgeFab.textContent = count;

  const bodyEl = document.getElementById('quote-drawer-body');
  if (!bodyEl) return;

  if (quotation.length === 0) {
    bodyEl.innerHTML = `
      <div style="text-align:center;padding:40px 20px;color:var(--text-muted);">
        <div style="font-size:3rem;margin-bottom:12px;">📋</div>
        <p style="font-weight:700;font-size:1rem;margin-bottom:4px;color:var(--text-primary);">Tu cotización está vacía</p>
        <p style="font-size:0.85rem;">Explora el catálogo y añade productos para generar tu Proforma PDF.</p>
      </div>`;
  } else {
    bodyEl.innerHTML = quotation.map(item => {
      const id = escapeAttr(item.id);
      const name = escapeHTML(item.name);
      const image = escapeAttr(resolveProductImage(item.image));
      return `
      <div class="quote-item-card">
        <img src="${image}" alt="${name}" class="quote-item-img" loading="lazy" decoding="async" onerror="handleProductImageError(this)" />
        <div class="quote-item-info">
          <div class="quote-item-title">${name}</div>
          <div class="quote-item-price">S/ ${Number(item.price).toFixed(2)} c/u</div>
          <div class="quote-item-qty">
            <button class="qty-btn" data-action="qty-dec" data-id="${id}">-</button>
            <span class="qty-val">${item.qty}</span>
            <button class="qty-btn" data-action="qty-inc" data-id="${id}">+</button>
            <span style="margin-left:auto;font-weight:800;font-size:0.88rem;">S/ ${(Number(item.price) * Number(item.qty)).toFixed(2)}</span>
          </div>
        </div>
        <button class="quote-item-remove" data-action="remove" data-id="${id}" title="Eliminar">&times;</button>
      </div>`;
    }).join('');
    bodyEl.querySelectorAll('[data-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        if (btn.dataset.action === 'qty-inc') updateQuotationQty(id, 1);
        else if (btn.dataset.action === 'qty-dec') updateQuotationQty(id, -1);
        else if (btn.dataset.action === 'remove') removeFromQuotation(id);
      });
    });
  }

  const { total, subtotal, igv } = getQuotationTotals();
  const subtotalEl = document.getElementById('quote-subtotal');
  const igvEl = document.getElementById('quote-igv');
  const totalEl = document.getElementById('quote-total');

  if (subtotalEl) subtotalEl.textContent = `S/ ${subtotal.toFixed(2)}`;
  if (igvEl) igvEl.textContent = `S/ ${igv.toFixed(2)}`;
  if (totalEl) totalEl.textContent = `S/ ${total.toFixed(2)}`;
}

function openQuotationDrawer() {
  const drawer = document.getElementById('quote-drawer');
  const overlay = document.getElementById('quote-drawer-overlay');
  if (!drawer) return;
  drawer.classList.add('active');
  drawer.setAttribute('aria-hidden', 'false');
  if (overlay) overlay.classList.add('active');
  window.__quoteLastFocus = document.activeElement;
  document.body.style.overflow = 'hidden';
  document.removeEventListener('keydown', quoteDrawerKeydown);
  document.addEventListener('keydown', quoteDrawerKeydown);
  setTimeout(() => document.getElementById('quote-drawer-close')?.focus(), 40);
}

function quoteDrawerKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeQuotationDrawer();
  }
}

function closeQuotationDrawer() {
  const drawer = document.getElementById('quote-drawer');
  const overlay = document.getElementById('quote-drawer-overlay');
  if (drawer) {
    drawer.classList.remove('active');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (overlay) overlay.classList.remove('active');
  document.removeEventListener('keydown', quoteDrawerKeydown);
  const modalOpen = document.getElementById('modal-overlay')?.classList.contains('active');
  const sidebarOpen = document.getElementById('sidebar')?.classList.contains('drawer-open');
  if (!modalOpen && !sidebarOpen) document.body.style.overflow = '';
  if (window.__quoteLastFocus && typeof window.__quoteLastFocus.focus === 'function') {
    window.__quoteLastFocus.focus();
    window.__quoteLastFocus = null;
  }
}

/**
 * Carga y comprime asíncronamente una imagen para su uso exclusivo en el PDF.
 * Reduce las dimensiones a un máximo razonable (300px) y genera un Data URL JPEG comprimido (calidad 0.75).
 * Cuenta con un timeout estricto de 1.5s y manejo de errores (fallback) para garantizar que NUNCA bloquee la cotización.
 */
function prepareOptimizedProductImage(src, maxDim = 300, quality = 0.75, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!src || typeof src !== 'string') {
      resolve(null);
      return;
    }

    let timer = setTimeout(() => {
      resolve(null);
    }, timeoutMs);

    const img = new Image();
    if (src.startsWith('http')) {
      img.crossOrigin = 'anonymous';
    }

    img.onload = () => {
      clearTimeout(timer);
      try {
        let width = img.naturalWidth || img.width || maxDim;
        let height = img.naturalHeight || img.height || maxDim;

        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round(height * (maxDim / width));
            width = maxDim;
          } else {
            width = Math.round(width * (maxDim / height));
            height = maxDim;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve(dataUrl);
      } catch (err) {
        console.warn('⚠️ Error al procesar imagen para PDF en canvas:', err);
        resolve(null);
      }
    };

    img.onerror = () => {
      clearTimeout(timer);
      if (!src.startsWith('http') && !src.startsWith('image/')) {
        const altSrc = `image/${src}`;
        const altImg = new Image();
        let altTimer = setTimeout(() => resolve(null), 1000);
        altImg.onload = () => {
          clearTimeout(altTimer);
          try {
            let width = altImg.naturalWidth || maxDim;
            let height = altImg.naturalHeight || maxDim;
            if (width > maxDim || height > maxDim) {
              if (width > height) {
                height = Math.round(height * (maxDim / width));
                width = maxDim;
              } else {
                width = Math.round(width * (maxDim / height));
                height = maxDim;
              }
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, width, height);
            ctx.drawImage(altImg, 0, 0, width, height);
            resolve(canvas.toDataURL('image/jpeg', quality));
          } catch {
            resolve(null);
          }
        };
        altImg.onerror = () => {
          clearTimeout(altTimer);
          resolve(null);
        };
        altImg.src = altSrc;
      } else {
        resolve(null);
      }
    };

    img.src = src;
  });
}

/**
 * Generación de Proforma PDF Empresarial vía html2pdf.js
 * Optimizado: ultrarrápido, comprimido en memoria sin modificar imágenes del servidor,
 * y con las imágenes ubicadas AL FINAL de toda la cotización (después del total neto).
 */
async function generateProformaPDF() {
  if (quotation.length === 0) {
    alert('Añade al menos un producto a la cotización antes de generar la Cotización en PDF.');
    return;
  }

  // Cargar html2pdf.js bajo demanda (solo al generar PDF)
  if (typeof html2pdf === 'undefined') {
    try {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js';
        s.onload = resolve;
        s.onerror = () => reject(new Error('No se pudo cargar html2pdf.js'));
        document.head.appendChild(s);
      });
    } catch (err) {
      console.error(err);
      alert('No se pudo cargar la librería de PDF. Intenta nuevamente.');
      return;
    }
  }

  const btnPdf = document.getElementById('btn-download-pdf');
  const originalBtnText = btnPdf ? btnPdf.innerHTML : '';
  if (btnPdf) {
    btnPdf.disabled = true;
    btnPdf.innerHTML = `⏳ Generando cotización...`;
  }

  // Permitir que el navegador repinte la UI para mostrar el estado "Generando cotización..."
  await new Promise(resolve => setTimeout(resolve, 60));

  const pdfContainer = document.getElementById('proforma-pdf-container');

  try {
    const clientNameRaw = (document.getElementById('quote-client-name')?.value.trim()) || 'Cliente Solicitante';
    const clientCompanyRaw = (document.getElementById('quote-client-company')?.value.trim()) || '';
    const clientRucRaw = (document.getElementById('quote-client-ruc')?.value.trim()) || '';
    const clientAddressRaw = (document.getElementById('quote-client-address')?.value.trim()) || '';

    const clientName = escapeHTML(clientNameRaw.slice(0, 120));
    const clientCompany = escapeHTML(clientCompanyRaw.slice(0, 200));
    const clientRuc = escapeHTML(clientRucRaw.slice(0, 20));
    const clientAddress = escapeHTML(clientAddressRaw.slice(0, 200));

    const today = new Date();
    const year = today.getFullYear();
    const month = String(today.getMonth() + 1).padStart(2, '0');
    const day = String(today.getDate()).padStart(2, '0');
    
    const seqNumber = String(nextQuoteNumber()).padStart(4, '0');
    const codeDoc = `COT-${year}${month}${day}-${seqNumber}`;
    
    const optionsDate = { day: '2-digit', month: 'long', year: 'numeric' };
    const fechaEmision = today.toLocaleDateString('es-PE', optionsDate);

    const { total, subtotal, igv } = getQuotationTotals();

    if (!pdfContainer) {
      throw new Error('Contenedor PDF no encontrado en el DOM');
    }

    // Verificar si el usuario desea incluir imágenes de productos
    const chkIncludeImages = document.getElementById('chk-include-images');
    const includeImages = chkIncludeImages ? chkIncludeImages.checked : true;

    // Pre-cargar y comprimir imágenes si la opción está activada
    let preparedImages = [];
    if (includeImages) {
      preparedImages = await Promise.all(
        quotation.map(item => prepareOptimizedProductImage(item.image))
      );
    }

    // Generar únicamente filas de texto claras sin imágenes en la celda
    const tableRowsHTML = quotation.map((item) => {
      const p = PRODUCTS.find(x => String(x.id) === String(item.id)) || {};
      const specsList = Object.entries(p.specs || {}).map(([k, v]) => `${escapeHTML(k)}: ${escapeHTML(v)}`).join(' · ');
      const itemName = escapeHTML(item.name);
      const itemId = escapeHTML(item.id);
      const itemBrand = escapeHTML(item.brand);
      const itemDesc = escapeHTML(p.description || '');

      return `
        <tr>
          <td style="text-align:center;font-weight:bold;vertical-align:top;padding-top:10px;">${Number(item.qty)}</td>
          <td style="vertical-align:top;">
            <strong style="font-size:11.5px;color:#1e3a8a;">${itemName}</strong>
            <span style="display:inline-block;background:#e2e8f0;color:#334155;font-size:9.5px;font-weight:700;padding:1px 6px;border-radius:4px;margin-left:6px;">ID: ${itemId}</span>
            ${item.brand ? `<br><small style="color:#475569;font-weight:600;">Marca: ${itemBrand}</small>` : ''}
            ${specsList ? `<br><small style="color:#64748b;font-style:italic;">Especificaciones: ${specsList}</small>` : ''}
            ${p.description ? `<br><small style="color:#64748b;display:block;margin-top:4px;line-height:1.3;">${itemDesc}</small>` : ''}
          </td>
          <td style="text-align:right;vertical-align:top;padding-top:10px;white-space:nowrap;">S/ ${Number(item.price).toFixed(2)}</td>
          <td style="text-align:right;font-weight:bold;vertical-align:top;padding-top:10px;white-space:nowrap;">S/ ${(Number(item.price) * Number(item.qty)).toFixed(2)}</td>
        </tr>
      `;
    }).join('');

    // La imagen DEBE SER SOLAMENTE LA IMAGEN, ubicada DESPUÉS del bloque del total final
    let galleryHTML = '';
    if (includeImages) {
      const itemsWithImages = quotation
        .map((item, idx) => ({ item, dataUrl: preparedImages[idx] }))
        .filter(entry => entry.dataUrl !== null);

      if (itemsWithImages.length > 0) {
        const cardsHTML = itemsWithImages.map(({ dataUrl }) => `
          <div class="pdf-standalone-image-card" style="page-break-inside:avoid!important;break-inside:avoid!important;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:12px;display:flex;align-items:center;justify-content:center;height:180px;box-sizing:border-box;">
            <img src="${escapeAttr(dataUrl)}" alt="Imagen de producto cotizado" style="max-width:100%;max-height:100%;object-fit:contain;display:block;margin:0 auto;" />
          </div>
        `).join('');

        galleryHTML = `
          <div class="pdf-gallery-section" style="margin-top:24px;padding-top:16px;border-top:2px solid #1e3a8a;page-break-inside:avoid!important;break-inside:avoid!important;">
            <div style="font-size:11px;font-weight:800;color:#1e3a8a;margin-bottom:12px;text-transform:uppercase;letter-spacing:0.5px;text-anchor:middle;text-align:center;">
              📷 IMÁGENES REFERENCIALES DE COTIZACIÓN
            </div>
            <div class="pdf-gallery-grid" style="display:grid;grid-template-columns:repeat(2, 1fr);gap:16px;">
              ${cardsHTML}
            </div>
          </div>
        `;
      }
    }

    pdfContainer.innerHTML = `
      <div class="proforma-pdf-page" id="proforma-pdf-content">
        <!-- Encabezado Corporativo Limpio -->
        <div class="pdf-header">
          <div class="pdf-company-info">
            <h1 style="color:#1e3a8a;font-size:22px;margin:0 0 6px 0;font-weight:800;">Elijo Tecnología</h1>
            <p style="margin:2px 0;font-size:11px;color:#334155;"><strong>Teléfono / WhatsApp:</strong> +51 918 394 348</p>
            <p style="margin:2px 0;font-size:11px;color:#334155;"><strong>Email:</strong> elijotecnologia@gmail.com</p>
            <p style="margin:2px 0;font-size:11px;color:#334155;"><strong>Web:</strong> www.elijotecnologia.com</p>
          </div>
          <div class="pdf-doc-box">
            <h2 style="font-size:18px;font-weight:800;color:#1e3a8a;margin:0 0 4px 0;">COTIZACIÓN</h2>
            <p class="pdf-doc-code" style="font-size:13px;font-weight:800;color:#1e3a8a;margin:2px 0;">N° ${codeDoc}</p>
            <p style="font-size:11px;margin:2px 0;color:#334155;"><strong>Fecha:</strong> ${fechaEmision}</p>
          </div>
        </div>

        <!-- Cliente y Condiciones -->
        <div class="pdf-client-section">
          <div class="pdf-client-col">
            <p><strong>ATENCIÓN / CLIENTE:</strong> ${clientName}</p>
            ${clientCompany ? `<p><strong>RAZÓN SOCIAL:</strong> ${clientCompany}</p>` : ''}
            ${clientRuc ? `<p><strong>RUC:</strong> ${clientRuc}</p>` : ''}
            ${clientAddress ? `<p><strong>DIRECCIÓN:</strong> ${clientAddress}</p>` : ''}
            <p><strong>FECHA EMISIÓN:</strong> ${fechaEmision}</p>
          </div>
          <div class="pdf-client-col">
            <p><strong>MONEDA:</strong> Soles (S/)</p>
            <p><strong>VALIDEZ DE OFERTA:</strong> ${QUOTE_VALIDITY_DAYS} Días Hábiles</p>
          </div>
        </div>

        <!-- Tabla de Items -->
        <table class="pdf-table">
          <thead>
            <tr>
              <th style="width: 8%; text-align: center;">CANT.</th>
              <th style="width: 56%;">PRODUCTO Y ESPECIFICACIONES</th>
              <th style="width: 18%; text-align: right;">P. UNIT. (S/)</th>
              <th style="width: 18%; text-align: right;">SUBTOTAL (S/)</th>
            </tr>
          </thead>
          <tbody>
            ${tableRowsHTML}
          </tbody>
        </table>

        <!-- Resumen de Totales y Notas Comerciales -->
        <div class="pdf-footer-section">
          <table class="pdf-totals-table">
            <tr>
              <td class="tot-lbl">Subtotal:</td>
              <td class="tot-val">S/ ${subtotal.toFixed(2)}</td>
            </tr>
            <tr>
              <td class="tot-lbl">IGV (18%):</td>
              <td class="tot-val">S/ ${igv.toFixed(2)}</td>
            </tr>
            <tr class="total-row">
              <td class="tot-lbl-main">TOTAL FINAL:</td>
              <td class="tot-val-main">S/ ${total.toFixed(2)}</td>
            </tr>
          </table>

          <div class="pdf-footer-note">
            <p class="note-main">📌 Cotización válida por ${QUOTE_VALIDITY_DAYS} días hábiles. Precios incluyen IGV.</p>
            <p class="note-sub">Gracias por confiar en Elijo Tecnología. No venimos a venderte, venimos a ayudarte a elegir.</p>
          </div>
        </div>

        <!-- IMÁGENES AL FINAL (SOLAMENTE LA IMAGEN, POSTERIOR AL TOTAL FINAL) -->
        ${galleryHTML}
      </div>
    `;

    pdfContainer.style.display = 'block';
    const element = document.getElementById('proforma-pdf-content');

    const opt = {
      margin:       0,
      filename:     `Cotizacion_ElijoTecnologia_${codeDoc}.pdf`,
      image:        { type: 'jpeg', quality: 0.98 },
      html2canvas:  { 
        scale: 2, 
        useCORS: true, 
        logging: false,
        scrollX: 0,
        scrollY: 0,
        letterRendering: true
      },
      jsPDF:        { unit: 'mm', format: 'a4', orientation: 'portrait' },
      pagebreak:    { mode: ['avoid-all', 'css', 'legacy'] }
    };

    if (typeof html2pdf !== 'undefined') {
      const pdfBlob = await html2pdf().set(opt).from(element).outputPdf('blob');
      const url = URL.createObjectURL(pdfBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = opt.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setTimeout(() => alert('PDF generado correctamente'), 150);
    } else {
      alert('La librería de PDF se encuentra cargando. Intenta nuevamente.');
    }
  } catch (err) {
    console.error('Error al generar PDF:', err);
    alert('No se pudo generar la cotización. Intenta nuevamente.');
  } finally {
    if (pdfContainer) pdfContainer.style.display = 'none';
    if (btnPdf) {
      btnPdf.disabled = false;
      btnPdf.innerHTML = originalBtnText;
    }
  }
}

/**
 * Genera un catalogo PDF profesional usando pdfMake.
 * Diseño editorial con identidad de Elijo Tecnologia.
 *
 * @param {Object} [options]
 * @param {string[]|null} [options.categories] IDs de categorías a incluir.
 *        null/undefined → catálogo general (todos los productos).
 * @param {string} [options.title] Título de portada.
 * @param {string} [options.headerLabel] Etiqueta del encabezado interno.
 */
async function generateCatalogPDF(options = {}) {
  // Si los productos aún están sincronizando, esperar unos segundos antes de avisar
  if ((typeof state !== 'undefined' && state.loading) && PRODUCTS.length === 0) {
    for (let espera = 0; espera < 40 && PRODUCTS.length === 0; espera++) {
      await new Promise(r => setTimeout(r, 250)); // máx. 10 s
    }
  }
  if (typeof PRODUCTS === 'undefined' || PRODUCTS.length === 0) {
    alert('No hay productos cargados para generar el catálogo.');
    return;
  }

  // ── Selector de categorías: filtrar ANTES de construir el documento ──
  const requestedCats = Array.isArray(options.categories)
    ? [...new Set(options.categories.map(c => String(c || '').trim().toLowerCase()).filter(Boolean))]
    : null;
  const filteredMode = !!(requestedCats && requestedCats.length);
  const sourceProducts = filteredMode
    ? PRODUCTS.filter(p => requestedCats.includes(String(p.category || '').trim().toLowerCase()))
    : PRODUCTS;

  if (sourceProducts.length === 0) {
    alert('Las categorías seleccionadas no tienen productos disponibles.\nElige otra categoría o descarga el catálogo general.');
    return;
  }

  // Cargar pdfMake y vfs_fonts bajo demanda
  if (typeof pdfMake === 'undefined') {
    try {
      await new Promise((resolve, reject) => {
        const sc = document.createElement('script');
        sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdfmake/0.2.7/pdfmake.min.js';
        sc.onload = () => {
          const sc2 = document.createElement('script');
          sc2.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdfmake/0.2.7/vfs_fonts.js';
          sc2.onload = resolve;
          sc2.onerror = () => reject(new Error('No se pudo cargar vfs_fonts'));
          document.head.appendChild(sc2);
        };
        sc.onerror = () => reject(new Error('No se pudo cargar pdfMake'));
        document.head.appendChild(sc);
      });
    } catch (err) {
      console.error(err);
      alert('No se pudo cargar la librería de PDF.');
      return;
    }
  }

  // Funcion auxiliar: optimizar imagen (max 70px, JPEG calidad 0.6)
  // maxD/quality personalizables (el logo de portada requiere mayor resolucion)
  function optimizeImg(src, maxD = 70, quality = 0.6) {
    return new Promise((resolve) => {
      if (!src) { resolve(null); return; }
      const img = new Image();
      if (src.startsWith('http')) img.crossOrigin = 'anonymous';
      let timer = setTimeout(() => resolve(null), 2000);
      img.onload = () => {
        clearTimeout(timer);
        try {
          let w = img.naturalWidth || img.width || maxD;
          let h = img.naturalHeight || img.height || maxD;
          if (w > maxD || h > maxD) {
            if (w > h) { h = Math.round(h * (maxD / w)); w = maxD; }
            else { w = Math.round(w * (maxD / h)); h = maxD; }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality));
        } catch (e) { resolve(null); }
      };
      img.onerror = () => { clearTimeout(timer); resolve(null); };
      img.src = src.startsWith('http') ? src : (src.startsWith('image/') ? src : 'image/' + src);
    });
  }

  // Agrupar productos por categoria (solo los de las categorías solicitadas)
  const byCat = {};
  for (const p of sourceProducts) {
    const c = p.category || 'otros';
    if (!byCat[c]) byCat[c] = [];
    byCat[c].push(p);
  }

  const catOrder = ['laptops', 'monitores', 'impresoras', 'componentes', 'almacenamiento', 'perifericos', 'tabletas', 'redes', 'software', 'celulares'];
  const cats = catOrder.filter(c => byCat[c] && byCat[c].length > 0);
  for (const c of Object.keys(byCat)) {
    if (!cats.includes(c) && byCat[c].length > 0) cats.push(c);
  }

  const catNames = {
    laptops: 'Portátiles', monitores: 'Monitores', impresoras: 'Impresoras',
    componentes: 'Componentes', almacenamiento: 'Almacenamiento', perifericos: 'Periféricos',
    tabletas: 'Tabletas', redes: 'Redes', software: 'Software', celulares: 'Celulares',
    otros: 'Otros',
  };

  // Avisar si alguna categoría solicitada quedó vacía (sin interrumpir el resto)
  if (filteredMode) {
    const vacias = requestedCats.filter(c => !byCat[c] || byCat[c].length === 0);
    if (vacias.length === requestedCats.length) {
      alert('Las categorías seleccionadas no tienen productos disponibles.\nElige otra categoría o descarga el catálogo general.');
      return;
    }
    if (vacias.length > 0) {
      const nombres = vacias.map(c => catNames[c] || c).join(', ');
      alert('Sin productos en: ' + nombres + '.\nSe generará el catálogo con las categorías seleccionadas que sí tienen productos.');
    }
  }

  // Pre-optimizar imagenes (lotes de 20) — solo de los productos incluidos
  const imgMap = {};
  const allProds = [...sourceProducts];
  const batchSize = 20;
  for (let i = 0; i < allProds.length; i += batchSize) {
    const batch = allProds.slice(i, i + batchSize);
    const results = await Promise.all(batch.map(p => optimizeImg(p.image)));
    batch.forEach((p, idx) => { imgMap[p.id] = results[idx]; });
  }

  // Construir contenido del PDF
  const content = [];

  // Portada
  // Cargar logo en buena resolucion para la portada
  const logoData = await optimizeImg('image/logo-elijo.png', 180, 0.8);

  const coverTitle = options.title || 'CATÁLOGO GENERAL';
  const includedNames = cats.map(c => catNames[c] || c);

  content.push({
    stack: [
      ...(logoData ? [{ image: logoData, width: 170, alignment: 'center', margin: [0, 60, 0, 30] }] : []),
      { text: 'ELIJO TECNOLOGÍA', style: 'title', alignment: 'center', margin: [0, 0, 0, 4] },
      { text: coverTitle, style: 'subtitle', alignment: 'center', margin: [0, 0, 0, 2] },
      { text: 'Productos tecnológicos · Edición 2026', style: 'small', alignment: 'center', margin: [0, 0, 0, filteredMode ? 6 : 16] },
      // Categorías incluidas en esta edición personalizada
      ...(filteredMode ? [{
        text: 'Categorías incluidas: ' + includedNames.join(' · ') + '  ·  ' + sourceProducts.length + ' productos',
        style: 'tiny', alignment: 'center', margin: [0, 0, 0, 12], color: '#1e3a8a',
      }] : []),
      // NOTA: pdfMake exige que canvas sea un ARRAY de comandos de dibujo
      { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 120, y2: 0, lineWidth: 1.5, lineColor: '#1e3a8a' }], alignment: 'center', margin: [0, 0, 0, 16] },
      { text: '"La elección es tuya"', style: 'italic', alignment: 'center', margin: [0, 0, 0, 4] },
      { text: 'Encuentra tecnología para estudiar, trabajar, crear y disfrutar.', style: 'body', alignment: 'center', margin: [0, 0, 0, 20] },
      { text: 'Chiclayo – Lambayeque, Perú · www.elijotecnologia.com · +51 918 394 348', style: 'small', alignment: 'center', margin: [0, 0, 0, 4] },
      { text: 'Generado el ' + new Date().toLocaleDateString('es-PE', { day: '2-digit', month: 'long', year: 'numeric' }), style: 'tiny', alignment: 'center', margin: [0, 0, 0, 24] },
      // Aviso comercial en la misma portada (evita hoja casi vacía)
      { stack: [
        { text: '¿Te interesa distribuir nuestros productos?', style: 'bold', margin: [0, 0, 0, 2] },
        { text: 'Consulta por nuestras condiciones y precios especiales para distribuidores. Los precios mostrados son de venta al público. Precios sujetos a variación sin previo aviso.', style: 'tiny', color: '#64748b' },
        { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="15"><rect width="30" height="15" fill="#1e3a8a"/><text x="50%" y="50%" fill="#ffffff" font-family="Arial" font-size="10" text-anchor="middle" dy="0.3em">ELIJO</text></svg>', width: 30, height: 15, margin: [4, 0, 0, 0] },
      ], margin: [0, 8, 0, 12], fillColor: '#f8fafc' },
    ],
    // IMPORTANTE: la portada NO fuerza salto propio. El primer encabezado de
    // categoría usa pageBreak:'before' y así se evita el doble salto que
    // generaba una página 2 vacía (solo encabezado y pie, sin productos).
  });

  // Categorias y productos
  for (const cat of cats) {
    const prods = (byCat[cat] || []).slice().sort((a, b) => a.name.localeCompare(b.name));
    if (prods.length === 0) continue;

    // Encabezado de categoria
    content.push({
      text: (catNames[cat] || cat).toUpperCase() + '  (' + prods.length + ')',
      style: 'categoryHeader',
      margin: [0, 12, 0, 4],
      pageBreak: 'before'
    });

    // Linea separadora
    content.push({
      canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1, lineColor: '#1e3a8a' }],
      margin: [0, 0, 0, 8]
    });

    // Productos en 2 columnas
    const rows = [];
    for (let i = 0; i < prods.length; i += 2) {
      const p1 = prods[i];
      const p2 = (i + 1 < prods.length) ? prods[i + 1] : null;

      const card1 = {
        stack: [
          {
            columns: [
              (imgMap[p1.id] ? { image: imgMap[p1.id], width: 45, height: 45, margin: [0, 0, 4, 0] } : { text: '', width: 45 }),
              {
                stack: [
                  { text: p1.name, style: 'productName', margin: [0, 0, 1, 0] },
                  { text: p1.brand || '', style: 'productBrand' },
                  ...(p1.description ? [{ text: p1.description, style: 'productDesc', margin: [0, 1, 0, 0] }] : []),
                  ...(Object.entries(p1.specs || {}).length > 0 ? [{ text: Object.entries(p1.specs).map(([k,v]) => k + ': ' + v).join(' · '), style: 'productSpecs', margin: [0, 1, 0, 0] }] : []),
                  { columns: [
                    { text: 'SKU: ' + p1.id, style: 'productSku', width: 'auto' },
                    { text: 'S/ ' + Number(p1.price).toFixed(2), style: 'productPrice', alignment: 'right', width: '*' },
                    ...(p1.fullClaro ? [{ text: 'FULL CLARO', style: 'productFullClaro', margin: [0, 1, 0, 0] }] : [])
                  ], margin: [0, 2, 0, 0] }
                ],
                width: '*'
              }
            ],
            columnGap: 4
          }
        ],
        border: [0.5, 0.5, 0.5, 0.5],
        borderColor: '#e2e8f0',
        margin: [0, 0, 0, 4],
        padding: [4, 4, 4, 4]
      };

      if (p2) {
        const card2 = {
          stack: [
            {
              columns: [
                (imgMap[p2.id] ? { image: imgMap[p2.id], width: 45, height: 45, margin: [0, 0, 4, 0] } : { text: '', width: 45 }),
                {
                  stack: [
                    { text: p2.name, style: 'productName', margin: [0, 0, 1, 0] },
                    { text: p2.brand || '', style: 'productBrand' },
                    ...(p2.description ? [{ text: p2.description, style: 'productDesc', margin: [0, 1, 0, 0] }] : []),
                    ...(Object.entries(p2.specs || {}).length > 0 ? [{ text: Object.entries(p2.specs).map(([k,v]) => k + ': ' + v).join(' · '), style: 'productSpecs', margin: [0, 1, 0, 0] }] : []),
                    { columns: [
                      { text: 'SKU: ' + p2.id, style: 'productSku', width: 'auto' },
                      { text: 'S/ ' + Number(p2.price).toFixed(2), style: 'productPrice', alignment: 'right', width: '*' },
                      ...(p2.fullClaro ? [{ text: 'FULL CLARO', style: 'productFullClaro', margin: [0, 1, 0, 0] }] : [])
                    ], margin: [0, 2, 0, 0] }
                  ],
                  width: '*'
                }
              ],
              columnGap: 4
            }
          ],
          border: [0.5, 0.5, 0.5, 0.5],
          borderColor: '#e2e8f0',
          margin: [0, 0, 0, 4],
          padding: [4, 4, 4, 4]
        };
        rows.push({ columns: [card1, card2], columnGap: 6, margin: [0, 0, 0, 0] });
      } else {
        rows.push({ columns: [card1, { text: '', width: '*' }], columnGap: 6, margin: [0, 0, 0, 0] });
      }
    }

    content.push(...rows);
  }

  // Definir estilos
  const styles = {
    title: { fontSize: 22, bold: true, color: '#1e3a8a', alignment: 'center' },
    subtitle: { fontSize: 11, bold: true, color: '#4F7AEC', alignment: 'center', characterSpacing: 2 },
    small: { fontSize: 8, color: '#64748b', alignment: 'center' },
    italic: { fontSize: 10, italics: true, color: '#334155', alignment: 'center' },
    body: { fontSize: 9, color: '#334155', alignment: 'center' },
    tiny: { fontSize: 7, color: '#64748b', alignment: 'center' },
    bold: { fontSize: 9, bold: true, color: '#1e3a8a' },
    categoryHeader: { fontSize: 11, bold: true, color: '#1e3a8a' },
    productName: { fontSize: 8, bold: true, color: '#1e3a8a' },
    productBrand: { fontSize: 7, color: '#64748b' },
    productDesc: { fontSize: 6.5, color: '#475569' },
    productSpecs: { fontSize: 6.5, color: '#94a3b8' },
    productSku: { fontSize: 6, color: '#94a3b8' },
    productPrice: { fontSize: 9, bold: true, color: '#1e3a8a' },
    productFullClaro: { fontSize: 6.5, bold: true, color: '#d32f2f', margin: [0, 1, 0, 0] },
    // Logo de la marca para el PDF
    logoElijo: { image: 'image/logo-elijo.svg', width: 40, height: 15, margin: [0, 2, 0, 0] },
  };

  // Definir documento
  const docDefinition = {
    pageSize: 'A4',
    pageOrientation: 'portrait',
    pageMargins: [35, 40, 35, 35],
    header: function(currentPage, pageCount) {
      if (currentPage === 1) return null;
      return {
        columns: [
          { text: 'ELIJO TECNOLOGÍA', fontSize: 8, bold: true, color: '#1e3a8a', width: '50%' },
          { text: options.headerLabel || 'Catálogo General 2026', fontSize: 7, color: '#64748b', alignment: 'right', width: '50%' }
        ],
        margin: [35, 15, 35, 0]
      };
    },
    footer: function(currentPage, pageCount) {
      return {
        columns: [
          { text: 'Elijo Tecnología · www.elijotecnologia.com', fontSize: 7, color: '#94a3b8', width: '50%' },
          { text: 'Página ' + currentPage + ' de ' + pageCount, fontSize: 7, color: '#94a3b8', alignment: 'right', width: '50%' }
        ],
        margin: [35, 0, 35, 15]
      };
    },
    content: content,
    styles: styles,
    defaultStyle: { font: 'Roboto' }
  };

  // Estado de carga en los botones que disparan la descarga
  const fileSuffix = filteredMode
    ? '_' + cats.slice(0, 3).map(c => c.charAt(0).toUpperCase() + c.slice(1)).join('-')
      + (cats.length > 3 ? '-etc' : '')
    : '';
  const pdfButtons = [
    document.getElementById('btn-catalog-pdf'),
    document.getElementById('logo-menu-catalog-pdf'),
    document.getElementById('pdf-cat-generate'),
  ].filter(Boolean);
  const originalLabels = pdfButtons.map(b => b.innerHTML);
  pdfButtons.forEach(b => { b.disabled = true; b.style.opacity = '0.6'; });
  const labelBtn = pdfButtons.find(b => b.id === 'btn-catalog-pdf') || pdfButtons[0];
  if (labelBtn) labelBtn.innerHTML = '⏳ Generando PDF…';

  try {
    pdfMake.createPdf(docDefinition).download(
      'Catalogo_ElijoTecnologia' + fileSuffix + '_' + new Date().toISOString().slice(0, 10) + '.pdf',
      undefined,
      (err) => {
        console.error('Error al generar el catálogo PDF:', err);
        alert('No se pudo generar el catálogo PDF. Revisa tu conexión e intenta nuevamente.');
      }
    );
  } catch (err) {
    console.error('Error al preparar el catálogo PDF:', err);
    alert('No se pudo generar el catálogo PDF. Intenta nuevamente.');
  } finally {
    pdfButtons.forEach((b, i) => {
      b.disabled = false;
      b.style.opacity = '';
      if (originalLabels[i] !== undefined) b.innerHTML = originalLabels[i];
    });
  }
}

// ─── Modal: selector de categorías para el catálogo PDF ──────────────────────
const pdfCatSelection = new Set();

function pdfCatCounts() {
  const counts = {};
  (typeof PRODUCTS !== 'undefined' ? PRODUCTS : []).forEach(p => {
    const c = String(p.category || '').trim().toLowerCase();
    counts[c] = (counts[c] || 0) + 1;
  });
  return counts;
}

function updatePdfCatSummary() {
  const summary = document.getElementById('pdf-cat-summary');
  if (!summary) return;
  const n = pdfCatSelection.size;
  if (n === 0) {
    summary.textContent = 'Ninguna categoría seleccionada · Se descargará el catálogo general';
  } else {
    const counts = pdfCatCounts();
    const total = [...pdfCatSelection].reduce((s, c) => s + (counts[c] || 0), 0);
    summary.textContent = `${n} categoría${n !== 1 ? 's' : ''} · ${total} producto${total !== 1 ? 's' : ''}`;
  }
}

function renderPdfCatGrid() {
  const grid = document.getElementById('pdf-cat-grid');
  if (!grid) return;
  const counts = pdfCatCounts();
  const cats = CATEGORIES.filter(c => c.id !== 'all');

  grid.innerHTML = cats.map(c => {
    const count = counts[c.id] || 0;
    const checked = pdfCatSelection.has(c.id);
    return `
      <label class="pdf-cat-item ${count === 0 ? 'is-empty' : ''}">
        <input type="checkbox" class="pdf-cat-check" value="${c.id}"
          ${checked ? 'checked' : ''} ${count === 0 ? 'disabled' : ''} />
        <span class="pdf-cat-item-body">
          <span class="pdf-cat-item-label">${c.icon} ${c.label}</span>
          <span class="pdf-cat-item-count">${count} prod.</span>
        </span>
      </label>`;
  }).join('');

  grid.querySelectorAll('.pdf-cat-check').forEach(cb => {
    cb.addEventListener('change', () => {
      if (cb.checked) pdfCatSelection.add(cb.value);
      else pdfCatSelection.delete(cb.value);
      updatePdfCatSummary();
    });
  });
  updatePdfCatSummary();
}

function openCatalogPDFModal() {
  const overlay = document.getElementById('pdf-cat-overlay');
  if (!overlay) { generateCatalogPDF(); return; } // sin modal: comportamiento original
  renderPdfCatGrid();
  overlay.classList.add('active');
  overlay.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  document.getElementById('pdf-cat-close')?.focus();
}

function closeCatalogPDFModal() {
  const overlay = document.getElementById('pdf-cat-overlay');
  if (!overlay) return;
  overlay.classList.remove('active');
  overlay.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
}

function initCatalogPDFModal() {
  const overlay = document.getElementById('pdf-cat-overlay');
  if (!overlay) return;

  document.getElementById('pdf-cat-close')?.addEventListener('click', closeCatalogPDFModal);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeCatalogPDFModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && overlay.classList.contains('active')) closeCatalogPDFModal();
  });

  document.getElementById('pdf-cat-all')?.addEventListener('click', () => {
    CATEGORIES.filter(c => c.id !== 'all').forEach(c => pdfCatSelection.add(c.id));
    renderPdfCatGrid();
  });
  document.getElementById('pdf-cat-none')?.addEventListener('click', () => {
    pdfCatSelection.clear();
    renderPdfCatGrid();
  });

  // Catálogo general (todas las categorías)
  document.getElementById('pdf-cat-general')?.addEventListener('click', () => {
    closeCatalogPDFModal();
    generateCatalogPDF();
  });

  // Generar PDF con las categorías elegidas
  document.getElementById('pdf-cat-generate')?.addEventListener('click', () => {
    const cats = [...pdfCatSelection];
    if (cats.length === 0) {
      alert('Selecciona al menos una categoría o usa "Catálogo general".');
      return;
    }
    const counts = pdfCatCounts();
    if (cats.every(c => !counts[c])) {
      alert('Las categorías seleccionadas no tienen productos disponibles.\nElige otra categoría o descarga el catálogo general.');
      return;
    }
    const labels = CATEGORIES.filter(c => cats.includes(c.id)).map(c => c.label);
    closeCatalogPDFModal();
    generateCatalogPDF({
      categories: cats,
      title: cats.length === 1 ? 'CATÁLOGO ' + labels[0].toUpperCase() : 'CATÁLOGO PERSONALIZADO',
      headerLabel: cats.length === 1 ? labels[0] + ' 2026' : 'Catálogo ' + labels.length + ' categorías',
    });
  });
}

// ─── Sticky coordinado: mide header + barra de categorías ────────────────────
// Sincroniza --sticky-top (altura real del header sticky) y --categories-h
// (altura de la barra de categorías) para que las tres capas
// (header → categorías → promo Claro) no se solapen en ningún breakpoint.
// Se mantiene con ResizeObserver porque la altura de la barra cambia cuando
// se renderizan los pills / cambia el breakpoint.
let stickyResizeObserver = null;
let stickyLastTop = '';
let stickyLastCats = '';

function syncStickyOffsets() {
  const header = document.querySelector('body > header');
  const bar = document.querySelector('.categories-bar');
  if (!header) return;

  const headerH = Math.round(header.getBoundingClientRect().height);
  if (headerH > 0) {
    const v = headerH + 'px';
    if (v !== stickyLastTop) {
      document.documentElement.style.setProperty('--sticky-top', v);
      stickyLastTop = v;
    }
  }
  if (bar) {
    const barH = Math.round(bar.getBoundingClientRect().height);
    if (barH > 0) {
      const v = barH + 'px';
      if (v !== stickyLastCats) {
        document.documentElement.style.setProperty('--categories-h', v);
        stickyLastCats = v;
      }
    }
  }
}

function setupStickySync() {
  syncStickyOffsets();
  window.addEventListener('resize', syncStickyOffsets, { passive: true });
  window.addEventListener('load', syncStickyOffsets);
  if ('ResizeObserver' in window && !stickyResizeObserver) {
    stickyResizeObserver = new ResizeObserver(() => syncStickyOffsets());
    const header = document.querySelector('body > header');
    const bar = document.querySelector('.categories-bar');
    if (header) stickyResizeObserver.observe(header);
    if (bar) stickyResizeObserver.observe(bar);
  }
}

function scrollToCatalog() {
  const catalogSection = document.getElementById('catalogo') || document.getElementById('products-grid');
  if (catalogSection) {
    const headerEl = document.querySelector('header');
    const headerHeight = headerEl ? headerEl.offsetHeight : 60;
    const offset = headerHeight + 12;
    const top = catalogSection.getBoundingClientRect().top + window.scrollY - offset;
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top, behavior: reduce ? 'auto' : 'smooth' });
  }
}

// ═════════════════════════════════════════════════════════════
// INICIALIZACIÓN Y EVENT LISTENERS
// ═════════════════════════════════════════════════════════════
function init() {
  // ─── Protección contra ejecuciones múltiples (idempotente) ───
  if (window.__elijoInitRan) { return; }
  window.__elijoInitRan = true;
  // ─── Buscador: búsqueda en vivo (debounce) + Enter/Lupa con scroll ───
  const searchInput = document.getElementById('search-input');
  const searchBtn = document.getElementById('search-btn');
  const searchWrap = searchInput ? searchInput.closest('.nav-search') : null;
  let searchDebounceTimer = null;

  const setSearchingState = (active) => {
    if (searchWrap) searchWrap.classList.toggle('is-searching', !!active);
  };

  const commitSearch = (scroll = true) => {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    setSearchingState(false);
    state.search = searchInput ? searchInput.value.trim() : '';
    renderProducts();
    if (scroll) scrollToCatalog();
  };

  const scheduleLiveSearch = () => {
    if (!searchInput) return;
    clearTimeout(searchDebounceTimer);
    const query = searchInput.value.trim();
    if (!query) {
      // Borrado total: limpieza inmediata, sin spinner ni scroll.
      setSearchingState(false);
      if (state.search !== '') {
        state.search = '';
        renderProducts();
      }
      return;
    }
    setSearchingState(true);
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      setSearchingState(false);
      state.search = query;
      renderProducts();
    }, 260);
  };

  if (searchInput) {
    searchInput.addEventListener('input', scheduleLiveSearch);

    searchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitSearch(true);
      } else if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        searchInput.value = '';
        commitSearch(false);
      }
    });
  }

  if (searchBtn) {
    searchBtn.addEventListener('click', (e) => {
      e.preventDefault();
      commitSearch(true);
    });
  }

  // Botón "Limpiar búsqueda" del estado vacío (delegado: el grid se re-renderiza).
  const productsGridEl = document.getElementById('products-grid');
  if (productsGridEl) {
    productsGridEl.addEventListener('click', (e) => {
      const clearBtn = e.target.closest('.btn-clear-search');
      if (!clearBtn) return;
      e.preventDefault();
      if (searchInput) searchInput.value = '';
      commitSearch(false);
    });
  }

  // Ordenar
  const sortSelect = document.getElementById('sort-select');
  if (sortSelect) {
    sortSelect.addEventListener('change', e => {
      state.sort = e.target.value;
      renderProducts();
    });
  }


  // Filtro de Precio
  const applyPrice = () => {
    const min = parseFloat(document.getElementById('price-min').value) || 0;
    const max = parseFloat(document.getElementById('price-max').value) || Infinity;
    state.priceMin = min;
    state.priceMax = max;
    renderProducts();
  };

  const priceMinInput = document.getElementById('price-min');
  const priceMaxInput = document.getElementById('price-max');
  if (priceMinInput) priceMinInput.addEventListener('change', applyPrice);
  if (priceMaxInput) priceMaxInput.addEventListener('change', applyPrice);

  // Filtro de condición (Nuevo / Reacondicionado)
  document.querySelectorAll('#condition-filters input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', () => {
      if (cb.checked) state.conditions.add(cb.value);
      else state.conditions.delete(cb.value);
      renderProducts();
    });
  });

  // Filtro de descuento mínimo
  const discountSelect = document.getElementById('discount-min-select');
  if (discountSelect) {
    discountSelect.addEventListener('change', () => {
      state.minDiscount = parseInt(discountSelect.value, 10) || 0;
      renderProducts();
    });
  }

  // Modal Overlay
  const overlay = document.getElementById('modal-overlay');
  if (overlay) {
    overlay.addEventListener('click', e => { if (e.target === overlay) closeModal(); });
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

  // Drawer Lateral Filtros Móvil
  const sidebar = document.getElementById('sidebar');
  const sidebarOverlay = document.getElementById('sidebar-overlay');
  const filterFab = document.getElementById('filter-fab');

  // En escritorio el panel de filtros está siempre visible; en móvil es
  // un drawer cerrado y debe quedar fuera del árbol de accesibilidad.
  const syncSidebarA11y = () => {
    if (!sidebar) return;
    const drawerMode = window.matchMedia('(max-width: 1024px)').matches;
    const isOpen = sidebar.classList.contains('drawer-open');
    const hidden = drawerMode && !isOpen;
    sidebar.setAttribute('aria-hidden', hidden ? 'true' : 'false');
    if (hidden) sidebar.setAttribute('inert', '');
    else sidebar.removeAttribute('inert');
  };
  syncSidebarA11y();
  window.addEventListener('resize', syncSidebarA11y, { passive: true });

  const openSidebarDrawer = () => {
    if (!sidebar || !sidebarOverlay) return;
    sidebar.classList.add('drawer-open');
    sidebar.setAttribute('aria-hidden', 'false');
    sidebar.removeAttribute('inert');
    sidebarOverlay.classList.add('active');
    window.__sidebarLastFocus = document.activeElement;
    document.body.style.overflow = 'hidden';
    setTimeout(() => document.getElementById('sidebar-close-btn')?.focus(), 40);
  };
  if (filterFab && sidebar && sidebarOverlay) {
    filterFab.addEventListener('click', openSidebarDrawer);
  }
  const navMenuToggle = document.getElementById('nav-menu-toggle');
  if (navMenuToggle && sidebar && sidebarOverlay) {
    navMenuToggle.addEventListener('click', openSidebarDrawer);
  }

  const closeSidebar = () => {
    if (sidebar) {
      sidebar.classList.remove('drawer-open');
      const drawerMode = window.matchMedia('(max-width: 1024px)').matches;
      sidebar.setAttribute('aria-hidden', drawerMode ? 'true' : 'false');
      if (drawerMode) sidebar.setAttribute('inert', '');
      else sidebar.removeAttribute('inert');
    }
    if (sidebarOverlay) sidebarOverlay.classList.remove('active');
    const modalOpen = document.getElementById('modal-overlay')?.classList.contains('active');
    const quoteOpen = document.getElementById('quote-drawer')?.classList.contains('active');
    if (!modalOpen && !quoteOpen) document.body.style.overflow = '';
    if (window.__sidebarLastFocus && typeof window.__sidebarLastFocus.focus === 'function') {
      window.__sidebarLastFocus.focus();
      window.__sidebarLastFocus = null;
    }
  };

  if (sidebarOverlay) sidebarOverlay.addEventListener('click', closeSidebar);
  const sidebarCloseBtn = document.getElementById('sidebar-close-btn');
  if (sidebarCloseBtn) sidebarCloseBtn.addEventListener('click', closeSidebar);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sidebar && sidebar.classList.contains('drawer-open')) {
      closeSidebar();
    }
  });

  // Cotización Drawer Events
  document.getElementById('nav-quote-btn')?.addEventListener('click', openQuotationDrawer);
  document.getElementById('quote-fab')?.addEventListener('click', openQuotationDrawer);
  document.getElementById('quote-drawer-close')?.addEventListener('click', closeQuotationDrawer);
  document.getElementById('quote-drawer-overlay')?.addEventListener('click', closeQuotationDrawer);
  document.getElementById('btn-clear-quote')?.addEventListener('click', clearQuotation);
  document.getElementById('btn-download-pdf')?.addEventListener('click', generateProformaPDF);
  document.getElementById('btn-catalog-pdf')?.addEventListener('click', (e) => { e.preventDefault(); openCatalogPDFModal(); });

  // Modal de categorías del catálogo PDF
  initCatalogPDFModal();

  // Persistir datos del cliente del cotizador
  ['quote-client-name', 'quote-client-company', 'quote-client-ruc', 'quote-client-address'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', saveQuoteClient);
  });

  // Logo interactivo dropdown
  const logoWrap = document.getElementById('nav-logo-wrap');
  const logoBtn = document.getElementById('nav-logo-btn');
  const logoDropdown = document.getElementById('logo-dropdown');

  if (logoBtn && logoDropdown) {
    const toggleLogoDropdown = (show) => {
      const active = show !== undefined ? show : !logoDropdown.classList.contains('active');
      logoDropdown.classList.toggle('active', active);
      if (logoWrap) logoWrap.classList.toggle('active', active);
      logoBtn.setAttribute('aria-expanded', active);
    };

    logoBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleLogoDropdown();
    });

    document.addEventListener('click', (e) => {
      if (logoWrap && !logoWrap.contains(e.target)) {
        toggleLogoDropdown(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') toggleLogoDropdown(false);
    });

    document.getElementById('logo-menu-home')?.addEventListener('click', (e) => {
      e.preventDefault();
      toggleLogoDropdown(false);
      state.search = '';
      state.category = 'all';
      state.brands = new Set();
      state.conditions = new Set();
      state.minDiscount = 0;
      state.priceMin = 0;
      state.priceMax = Infinity;
      state.ram = new Set();
      state.processor = new Set();
      state.storage = new Set();
      state.screenSize = new Set();
      const searchInput = document.getElementById('search-input');
      if (searchInput) searchInput.value = '';
      const heroSearchInput = document.getElementById('hero-search-input');
      if (heroSearchInput) heroSearchInput.value = '';
      const discountSelect = document.getElementById('discount-min-select');
      if (discountSelect) discountSelect.value = '0';
      document.querySelectorAll('#condition-filters input[type="checkbox"]').forEach(cb => { cb.checked = false; });
      const pmi = document.getElementById('price-min');
      if (pmi) pmi.value = '';
      const pmax = document.getElementById('price-max');
      if (pmax) pmax.value = '';
      renderCategoryPills();
      renderDropdownCategories();
      renderBrandFilters();
      renderMasterFiltersSidebar();
      renderProducts();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.getElementById('logo-menu-offers')?.addEventListener('click', (e) => {
      e.preventDefault();
      toggleLogoDropdown(false);
      const offersSection = document.getElementById('offers-section');
      if (offersSection) {
        offersSection.style.display = 'block';
        offersSection.scrollIntoView({ behavior: 'smooth' });
      }
    });

    document.getElementById('logo-menu-quote')?.addEventListener('click', (e) => {
      e.preventDefault();
      toggleLogoDropdown(false);
      openQuotationDrawer();
    });

    document.getElementById('logo-menu-catalog-pdf')?.addEventListener('click', (e) => {
      e.preventDefault();
      toggleLogoDropdown(false);
      openCatalogPDFModal();
    });
  }

  // Manejadores de eventos para el Footer (Categorías, Marcas e Información)
  document.querySelectorAll('[data-footer-cat]').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const cat = link.dataset.footerCat;
      if (cat) {
        state.category = cat;
        renderCategoryPills();
        renderDropdownCategories();
        renderProducts();
        scrollToCatalog();
      }
    });
  });

  document.querySelectorAll('[data-footer-brand]').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const brand = link.dataset.footerBrand;
      if (brand) {
        state.brands = new Set([brand]);
        renderBrandFilters();
        renderProducts();
        scrollToCatalog();
      }
    });
  });

  document.querySelectorAll('[data-footer-info]').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const topic = link.dataset.footerInfo || 'Información';
      // Muestra un mensaje amigable en lugar de saltar agresivamente al top
      const notification = document.createElement('div');
      notification.className = 'info-toast';
      notification.innerHTML = `<span>ℹ️ <strong>${escapeHTML(topic)}</strong>: Sección en desarrollo. Próximamente incluirá información detallada.</span>`;
      document.body.appendChild(notification);
      setTimeout(() => notification.classList.add('active'), 10);
      setTimeout(() => {
        notification.classList.remove('active');
        setTimeout(() => notification.remove(), 300);
      }, 3500);
    });
  });

  // Inicializar Sistema de Banners Publicitarios
  initBannerSystem();

  // Cargar datos del cliente del cotizador (persistidos)
  const qClient = loadQuoteClient();
  const nameEl = document.getElementById('quote-client-name');
  const companyEl = document.getElementById('quote-client-company');
  const rucEl = document.getElementById('quote-client-ruc');
  const addrEl = document.getElementById('quote-client-address');
  if (nameEl && qClient.name) nameEl.value = qClient.name;
  if (companyEl && qClient.company) companyEl.value = qClient.company;
  if (rucEl && qClient.ruc) rucEl.value = qClient.ruc;
  if (addrEl && qClient.address) addrEl.value = qClient.address;

  // Cargar productos
  loadProducts();
}

// Renderiza las pills de filtros activos en el encabezado del sidebar.
function renderFilterPills() {
  const pillContainer = document.getElementById('filter-pills');
  if (!pillContainer) return;

  const activePrice = state.priceMin > 0 || state.priceMax < Infinity;
  const activeDiscount = state.minDiscount > 0;
  let html = '';

  state.brands.forEach(brand => {
    const count = PRODUCTS.filter(p => p.brand && p.brand === brand).length;
    html += `<span class="filter-pill" data-brand="${escapeAttr(brand)}" role="button" tabindex="0" title="Haz clic para quitar">
      ${escapeHTML(brand)} <span class="pill-count">${count}</span> <span class="pill-close" aria-hidden="true">✕</span>
    </span>`;
  });

  const conditionLabels = { nuevo: 'Nuevo', reacondicionado: 'Reacondicionado' };
  state.conditions.forEach(cond => {
    html += `<span class="filter-pill" data-condition="${escapeAttr(cond)}" role="button" tabindex="0" title="Haz clic para quitar">
      ${escapeHTML(conditionLabels[cond] || cond)} <span class="pill-close" aria-hidden="true">✕</span>
    </span>`;
  });

  state.ram.forEach(ram => {
    html += `<span class="filter-pill" data-master="ram" data-value="${escapeAttr(ram)}" role="button" tabindex="0" title="Haz clic para quitar">
      RAM: ${escapeHTML(ram.replace(/gb$/i, ' GB'))} <span class="pill-close" aria-hidden="true">✕</span>
    </span>`;
  });

  state.processor.forEach(processor => {
    html += `<span class="filter-pill" data-master="processor" data-value="${escapeAttr(processor)}" role="button" tabindex="0" title="Haz clic para quitar">
      ${escapeHTML(PROCESSOR_LABELS[processor] || processor)} <span class="pill-close" aria-hidden="true">✕</span>
    </span>`;
  });

  state.storage.forEach(storage => {
    html += `<span class="filter-pill" data-master="storage" data-value="${escapeAttr(storage)}" role="button" tabindex="0" title="Haz clic para quitar">
      Almacenamiento: ${escapeHTML(storage)} <span class="pill-close" aria-hidden="true">✕</span>
    </span>`;
  });

  state.screenSize.forEach(screen => {
    html += `<span class="filter-pill" data-master="screen" data-value="${escapeAttr(screen)}" role="button" tabindex="0" title="Haz clic para quitar">
      Pantalla: ${escapeHTML(screen)} <span class="pill-close" aria-hidden="true">✕</span>
    </span>`;
  });

  if (activePrice) {
    const minLab = state.priceMin > 0 ? `S/ ${state.priceMin.toLocaleString('es-PE')}` : 'Sin mínimo';
    const maxLab = state.priceMax < Infinity ? `S/ ${state.priceMax.toLocaleString('es-PE')}` : 'Sin límite';
    html += `<span class="filter-pill" data-clear="price" role="button" tabindex="0" title="Haz clic para quitar">
      Precio: ${escapeHTML(minLab)} – ${escapeHTML(maxLab)} <span class="pill-close" aria-hidden="true">✕</span>
    </span>`;
  }

  if (activeDiscount) {
    html += `<span class="filter-pill" data-clear="discount" role="button" tabindex="0" title="Haz clic para quitar">
      Descuento mín.: ${state.minDiscount}% <span class="pill-close" aria-hidden="true">✕</span>
    </span>`;
  }

  pillContainer.innerHTML = html || '<span style="color:var(--text-muted)">Sin filtros</span>';
}

/* ===== RENDERIZADO DE FILTROS INTELIGENTES ===== */

/** Configuración de cada filtro maestro: estado, contenedor y atributo de datos. */
const MASTER_FILTER_UI = {
  ram: { stateKey: 'ram', containerId: 'ram-filters', dataKey: 'ram' },
  processor: { stateKey: 'processor', containerId: 'processor-filters', dataKey: 'processor' },
  storage: { stateKey: 'storage', containerId: 'storage-filters', dataKey: 'storage' },
  screen: { stateKey: 'screenSize', containerId: 'screen-size-filters', dataKey: 'screen' },
};

/** Actualiza el estado visual (active + contador) de las opciones de un filtro maestro. */
function updateMasterOptionStates(containerId, dataKey, selectedSet) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.querySelectorAll('.master-filter-option').forEach(opt => {
    const active = selectedSet.has(opt.dataset[dataKey]);
    opt.classList.toggle('active', active);
    const countEl = opt.querySelector('.filter-count');
    if (countEl) countEl.textContent = (active ? '✓ ' : '') + (countEl.dataset.count || '');
  });
}

/** Renderiza un grupo de filtro maestro (buscador + opciones con contador). */
function renderMasterFilterGroup({ containerId, dataKey, stateKey, icon, placeholder, options }) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const selected = state[stateKey];

  let html = `<input type="text" class="master-filter-search" placeholder="${escapeAttr(placeholder)}" aria-label="${escapeAttr(placeholder)}" autocomplete="off"/>`;
  html += `<div class="master-filter-options">`;
  if (!options.length) {
    html += `<div class="master-filter-empty">Sin datos disponibles en el catálogo</div>`;
  }
  options.forEach(opt => {
    const active = selected.has(opt.value);
    html += `<label class="master-filter-option${active ? ' active' : ''}" data-${dataKey}="${escapeAttr(opt.value)}" data-filter-label="${escapeAttr(opt.searchText || opt.label)}">
      <span class="filter-icon" aria-hidden="true">${icon}</span>
      <span class="filter-label">${escapeHTML(opt.label)}</span>
      <span class="filter-count" data-count="${opt.count}">${active ? '✓ ' : ''}${opt.count}</span>
    </label>`;
  });
  html += `</div>`;
  html += `<div class="master-filter-empty master-filter-no-match" style="display:none;">Sin coincidencias</div>`;
  container.innerHTML = html;

  const search = container.querySelector('.master-filter-search');
  if (search) {
    search.addEventListener('input', () => {
      const q = normalizeSearchText(search.value);
      let visible = 0;
      container.querySelectorAll('.master-filter-option').forEach(opt => {
        const label = normalizeSearchText(opt.dataset.filterLabel || opt.textContent || '');
        const show = !q || label.includes(q);
        opt.style.display = show ? '' : 'none';
        if (show) visible++;
      });
      const noMatch = container.querySelector('.master-filter-no-match');
      if (noMatch) noMatch.style.display = visible ? 'none' : 'block';
    });
  }

  container.querySelectorAll('.master-filter-option').forEach(opt => {
    opt.addEventListener('click', () => {
      const value = opt.dataset[dataKey];
      if (!value) return;
      if (state[stateKey].has(value)) state[stateKey].delete(value);
      else state[stateKey].add(value);
      updateMasterOptionStates(containerId, dataKey, state[stateKey]);
      renderProducts();
    });
  });
}

/** Renderiza las opciones de filtro de RAM. */
function renderRamFilters() {
  const options = getAllRamCapabilities().map(v => ({
    value: v,
    label: v.replace(/gb$/i, ' GB'),
    searchText: `${v} ${v.replace(/gb$/i, ' GB')}`,
    count: PRODUCTS.filter(p => getProductRamValue(p) === v).length
  }));
  renderMasterFilterGroup({
    containerId: 'ram-filters', dataKey: 'ram', stateKey: 'ram', icon: '💾',
    placeholder: '🔍 Buscar RAM…', options
  });
}

/** Renderiza las opciones de filtro de procesador. */
function renderProcessorFilters() {
  const options = getAllProcessorModels().map(id => {
    const label = PROCESSOR_LABELS[id] || id;
    return {
      value: id,
      label,
      searchText: `${id} ${label} ${label.replace(/^Intel |^AMD /, '')}`,
      count: PRODUCTS.filter(p => getProductProcessorValue(p) === id).length
    };
  });
  renderMasterFilterGroup({
    containerId: 'processor-filters', dataKey: 'processor', stateKey: 'processor', icon: '🔬',
    placeholder: '🔍 Buscar procesador…', options
  });
}

/** Renderiza las opciones de filtro de almacenamiento. */
function renderStorageFilters() {
  const options = getAllStorageCapabilities().map(token => ({
    value: token,
    label: token,
    searchText: token,
    count: PRODUCTS.filter(p => getProductStorageValues(p).includes(token)).length
  }));
  renderMasterFilterGroup({
    containerId: 'storage-filters', dataKey: 'storage', stateKey: 'storage', icon: '💿',
    placeholder: '🔍 Buscar almacenamiento…', options
  });
}

/** Renderiza las opciones de filtro de tamaño de pantalla. */
function renderScreenSizeFilters() {
  const options = getAllScreenSizes().map(size => ({
    value: size,
    label: size,
    searchText: `${size} ${size.replace('"', ' pulgadas')}`,
    count: PRODUCTS.filter(p => getProductScreenSizeValue(p) === size).length
  }));
  renderMasterFilterGroup({
    containerId: 'screen-size-filters', dataKey: 'screen', stateKey: 'screenSize', icon: '📱',
    placeholder: '🔍 Buscar pantalla…', options
  });
}

/* ===== RENDERIZADO DEL CONTENEDOR DE FILTROS MAESTROS ===== */
function renderMasterFiltersSidebar() {
  const sidebar = document.getElementById('master-filters-sidebar');
  if (!sidebar) return;

  sidebar.innerHTML = `
    <div class="master-filter-group">
      <div class="master-filters-title">RAM</div>
      <div id="ram-filters"></div>
    </div>
    <div class="master-filter-group">
      <div class="master-filters-title">Procesador</div>
      <div id="processor-filters"></div>
    </div>
    <div class="master-filter-group">
      <div class="master-filters-title">Almacenamiento</div>
      <div id="storage-filters"></div>
    </div>
    <div class="master-filter-group">
      <div class="master-filters-title">Tamaño de pantalla</div>
      <div id="screen-size-filters"></div>
    </div>
  `;

  renderRamFilters();
  renderProcessorFilters();
  renderStorageFilters();
  renderScreenSizeFilters();
  renderFilterPills();
}

// Limpiar Filtros
const clearFiltersBtn = document.getElementById('btn-clear-filters');
if (clearFiltersBtn) {
  clearFiltersBtn.addEventListener('click', () => {
    state.search = '';
    state.category = 'all';
    state.brands = new Set();
    state.conditions = new Set();
    state.minDiscount = 0;
    state.priceMin = 0;
    state.priceMax = Infinity;
    state.ram = new Set();
    state.processor = new Set();
    state.storage = new Set();
    state.screenSize = new Set();
    const si = document.getElementById('search-input');
    if (si) si.value = '';
    const heroSi = document.getElementById('hero-search-input');
    if (heroSi) heroSi.value = '';
    const discountSelect = document.getElementById('discount-min-select');
    if (discountSelect) discountSelect.value = '0';
    document.querySelectorAll('#condition-filters input[type="checkbox"]').forEach(cb => { cb.checked = false; });
    const pmi = document.getElementById('price-min');
    if (pmi) pmi.value = '';
    const pmax = document.getElementById('price-max');
    if (pmax) pmax.value = '';
    const ss = document.getElementById('sort-select');
    if (ss) ss.value = 'variety';
    state.sort = 'variety';
    renderCategoryPills();
    renderDropdownCategories();
    renderBrandFilters();
    renderMasterFiltersSidebar();
    renderProducts();
  });
}

// Individual filter clearing - Brand pills
document.addEventListener('click', e => {
  const pill = e.target.closest('.filter-pill[data-brand]');
  if (pill) {
    const brand = pill.dataset.brand;
    state.brands.delete(brand);
    renderFilterPills();
    renderProducts();
    const allPills = document.querySelectorAll(`.brand-option-propuesta[data-brand="${brand}"]`);
    allPills.forEach(p => {
      p.classList.toggle('active', state.brands.has(brand));
    });
    const count = PRODUCTS.filter(p => p.brand && p.brand === brand).length;
    const pillCount = pill.querySelector('.pill-count');
    if (pillCount) pillCount.textContent = count;
  }
});

// Individual filter clearing - Condition pills
document.addEventListener('click', e => {
  const pill = e.target.closest('.filter-pill[data-condition]');
  if (pill) {
    const cond = pill.dataset.condition;
    state.conditions.delete(cond);
    const cb = document.getElementById(`cond-${cond}`);
    if (cb) cb.checked = false;
    renderFilterPills();
    renderProducts();
  }
});

// Individual filter clearing - Master filters pills (RAM, procesador, almacenamiento, pantalla)
document.addEventListener('click', e => {
  const masterPill = e.target.closest('.filter-pill[data-master]');
  if (masterPill) {
    const ui = MASTER_FILTER_UI[masterPill.dataset.master];
    if (!ui) return;
    state[ui.stateKey].delete(masterPill.dataset.value);
    updateMasterOptionStates(ui.containerId, ui.dataKey, state[ui.stateKey]);
    renderProducts();
    return;
  }
  const clearPill = e.target.closest('.filter-pill[data-clear]');
  if (clearPill) {
    const type = clearPill.dataset.clear;
    if (type === 'price') {
      state.priceMin = 0;
      state.priceMax = Infinity;
      const pmi = document.getElementById('price-min');
      const pmax = document.getElementById('price-max');
      if (pmi) pmi.value = '';
      if (pmax) pmax.value = '';
    } else if (type === 'discount') {
      state.minDiscount = 0;
      const ds = document.getElementById('discount-min-select');
      if (ds) ds.value = '0';
    }
    renderProducts();
  }
});

// Accesibilidad: Enter/Espacio en pills activas (role="button")
document.addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('.filter-pill[role="button"]')) {
    e.preventDefault();
    e.target.click();
  }
});


// ─── Sistema de Efectos de Scroll Tipo Apple (IntersectionObserver) ───────
let scrollRevealObserver = null;

function observeScrollReveal() {
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.querySelectorAll('.product-card').forEach(card => card.classList.add('reveal-visible'));
    return;
  }

  if (!scrollRevealObserver) {
    scrollRevealObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          entry.target.classList.add('reveal-visible');
          scrollRevealObserver.unobserve(entry.target);
        }
      });
    }, { threshold: 0.08, rootMargin: '0px 0px -40px 0px' });
  }

  document.querySelectorAll('.product-card:not(.reveal-visible)').forEach(card => {
    scrollRevealObserver.observe(card);
  });
}

document.addEventListener('DOMContentLoaded', () => {
  initBrandIntro();
  window.addEventListener('hashchange', handleProductHash);
  init();
  // Sticky coordinado header ↔ barra de categorías
  setupStickySync();
});

// ─── [Partículas flotantes eliminadas — Tarea 2] ─────────────────────────────
// La animación de iconos flotantes y el canvas fueron eliminados por solicitud.


// ─── Buscador Hero Sincronizado ────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const mainSearchInput = document.getElementById('search-input');
  const heroSearchInput = document.getElementById('hero-search-input');
  const heroSearchBtn = document.getElementById('hero-search-btn');

  if (mainSearchInput && heroSearchInput) {
    // Sincronizar texto en silencio sin disparar búsquedas impulsivas
    heroSearchInput.addEventListener('input', (e) => {
      mainSearchInput.value = e.target.value;
      if (e.target.value.trim() === '' && state.search !== '') {
        state.search = '';
        renderProducts();
      }
    });

    const runHeroSearch = () => {
      const query = heroSearchInput.value.trim();
      mainSearchInput.value = query;
      state.search = query;
      renderProducts();
      scrollToCatalog();
    };

    heroSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runHeroSearch();
      }
    });

    if (heroSearchBtn) {
      heroSearchBtn.addEventListener('click', (e) => {
        e.preventDefault();
        runHeroSearch();
      });
    }

    mainSearchInput.addEventListener('input', (e) => {
      heroSearchInput.value = e.target.value;
    });
  }
});

// ─── Botones de Categoría del Hero — conectados al sistema de filtros real ───
document.addEventListener('DOMContentLoaded', () => {
  const heroCatRow = document.getElementById('hero-cat-row');
  if (!heroCatRow) return;

  heroCatRow.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-hero-cat]');
    if (!btn) return;
    const cat = btn.dataset.heroCat;
    if (typeof state !== 'undefined') {
      state.category = cat;
      if (typeof renderCategoryPills === 'function') renderCategoryPills();
      if (typeof renderDropdownCategories === 'function') renderDropdownCategories();
      if (typeof renderProducts === 'function') renderProducts();
      if (typeof scrollToCatalog === 'function') {
        scrollToCatalog();
      } else {
        const catalogSection = document.getElementById('catalogo') || document.getElementById('products-grid');
        if (catalogSection) {
          const offset = 116;
          const top = catalogSection.getBoundingClientRect().top + window.scrollY - offset;
          window.scrollTo({ top, behavior: 'smooth' });
        }
      }
    }
  });
});

// --- PROPUESTA: renderizado compacto de marcas ---

// Evento toggle "Ver todas" — añadido al final para que la función hoisted esté disponible
const verTodas = document.getElementById('ver-todas');
if (verTodas) {
  verTodas.addEventListener('click', () => {
    const container = document.getElementById('brand-filters');
    if (container) {
      container.dataset.mostrando = (container.dataset.mostrando === 'todos') ? 'topes' : 'todos';
      renderBrandFilters();
    }
  });
}


