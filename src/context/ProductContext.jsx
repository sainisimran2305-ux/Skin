import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { PRODUCTS as STATIC_PRODUCTS } from '../data/products';
import { INGREDIENTS as STATIC_INGREDIENTS } from '../data/ingredients';
import { getApiBaseUrl } from '../utils/api';
import { idbGet, idbSet, idbRemove } from '../utils/idbStorage';

const ProductContext = createContext();

const API_BASE_URL = getApiBaseUrl();
const STORAGE_KEY = 'prakriti_products_v4';
const PENDING_SYNC_KEY = 'prakriti_products_pending_sync_v1';

function readPendingSync() {
  try {
    const raw = localStorage.getItem(PENDING_SYNC_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        upserts: Array.isArray(parsed?.upserts) ? parsed.upserts : [],
        deletes: Array.isArray(parsed?.deletes) ? parsed.deletes : [],
      };
    }
  } catch (e) {
    console.warn('Failed to read pending product sync queue:', e);
  }
  return { upserts: [], deletes: [] };
}

function writePendingSync(queue) {
  try {
    if ((!queue.upserts || queue.upserts.length === 0) && (!queue.deletes || queue.deletes.length === 0)) {
      localStorage.removeItem(PENDING_SYNC_KEY);
    } else {
      localStorage.setItem(PENDING_SYNC_KEY, JSON.stringify(queue));
    }
  } catch (e) {
    console.warn('Failed to persist pending sync queue:', e);
  }
}

export const ProductProvider = ({ children }) => {
  const [products, setProducts] = useState(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch (e) {
      console.warn('Could not read products from localStorage:', e);
    }
    return STATIC_PRODUCTS;
  });

  const [ingredients, setIngredients] = useState(STATIC_INGREDIENTS);
  const [loading, setLoading] = useState(true);
  const [backendActive, setBackendActive] = useState(false);
  const retryTimerRef = useRef(null);

  // Persist to IndexedDB (unlimited for uploaded images) and mirror to localStorage when it fits
  const persistProductsLocally = useCallback(async (newProducts) => {
    await idbSet(STORAGE_KEY, newProducts);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(newProducts));
    } catch (e) {
      // Remove stale localStorage snapshot if quota exceeded so IndexedDB remains authoritative
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch (_) {
        // ignore
      }
      console.warn('localStorage quota reached; stored full catalog in IndexedDB instead.');
    }
  }, []);

  const saveProducts = useCallback(
    (newProducts) => {
      setProducts(newProducts);
      persistProductsLocally(newProducts);
    },
    [persistProductsLocally]
  );

  // Queue an offline upsert/delete to sync once backend wakes up or reconnects
  const queuePendingUpsert = (id) => {
    const queue = readPendingSync();
    const upserts = Array.from(new Set([...queue.upserts, id]));
    const deletes = queue.deletes.filter((d) => d !== id);
    writePendingSync({ upserts, deletes });
  };

  const queuePendingDelete = (id) => {
    const queue = readPendingSync();
    const deletes = Array.from(new Set([...queue.deletes, id]));
    const upserts = queue.upserts.filter((u) => u !== id);
    writePendingSync({ upserts, deletes });
  };

  const clearPendingId = (id) => {
    const queue = readPendingSync();
    writePendingSync({
      upserts: queue.upserts.filter((u) => u !== id),
      deletes: queue.deletes.filter((d) => d !== id),
    });
  };

  const syncProductToBackend = async (product) => {
    const res = await fetch(`${API_BASE_URL}/api/products/${encodeURIComponent(product.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(product),
    });
    if (res.status === 404) {
      const createRes = await fetch(`${API_BASE_URL}/api/products/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(product),
      });
      if (!createRes.ok) {
        throw new Error(`Backend create failed (${createRes.status})`);
      }
      return await createRes.json();
    }
    if (!res.ok) {
      throw new Error(`Backend update failed (${res.status})`);
    }
    return await res.json();
  };

  const flushPendingChanges = useCallback(async (localCatalog) => {
    const queue = readPendingSync();
    if (queue.upserts.length === 0 && queue.deletes.length === 0) return;

    const remainingUpserts = [];
    for (const id of queue.upserts) {
      const prod = localCatalog.find((p) => p.id === id);
      if (!prod) continue;
      try {
        await syncProductToBackend(prod);
      } catch (err) {
        remainingUpserts.push(id);
      }
    }

    const remainingDeletes = [];
    for (const id of queue.deletes) {
      try {
        const res = await fetch(`${API_BASE_URL}/api/products/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        });
        if (!res.ok && res.status !== 404) {
          remainingDeletes.push(id);
        }
      } catch (err) {
        remainingDeletes.push(id);
      }
    }

    writePendingSync({ upserts: remainingUpserts, deletes: remainingDeletes });
  }, []);

  const fetchCatalogFromBackend = useCallback(async () => {
    try {
      setLoading(true);
      // Read IndexedDB first so large uploaded images appear immediately even before network completes
      const idbProducts = await idbGet(STORAGE_KEY);
      const localCatalog = Array.isArray(idbProducts) && idbProducts.length > 0 ? idbProducts : products;
      if (Array.isArray(idbProducts) && idbProducts.length > 0) {
        setProducts(idbProducts);
      }

      // Push any offline edits made while backend was sleeping/unavailable
      await flushPendingChanges(localCatalog);

      // Fetch authoritative catalog from backend API
      const productsRes = await fetch(`${API_BASE_URL}/api/products/`);
      if (!productsRes.ok) throw new Error('Failed to fetch products');
      const dbProducts = await productsRes.json();

      if (Array.isArray(dbProducts) && dbProducts.length > 0) {
        setProducts(dbProducts);
        await persistProductsLocally(dbProducts);
      }

      try {
        const ingredientsRes = await fetch(`${API_BASE_URL}/api/ingredients/`);
        if (ingredientsRes.ok) {
          const dbIngredients = await ingredientsRes.json();
          if (Array.isArray(dbIngredients) && dbIngredients.length > 0) {
            setIngredients(dbIngredients);
          }
        }
      } catch (_) {
        // Keep static ingredients fallback
      }

      setBackendActive(true);
      return true;
    } catch (err) {
      console.warn('Backend API connection offline/not reachable, using local catalog state:', err.message);
      setBackendActive(false);
      return false;
    } finally {
      setLoading(false);
    }
  }, [flushPendingChanges, persistProductsLocally]);

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      const ok = await fetchCatalogFromBackend();
      // If Render backend is waking up from cold start, retry automatically once after 15s
      if (!ok && !cancelled) {
        retryTimerRef.current = setTimeout(() => {
          if (!cancelled) fetchCatalogFromBackend();
        }, 15000);
      }
    };
    init();

    // Also refresh when another tab updates localStorage
    const handleStorage = (e) => {
      if (e.key === STORAGE_KEY && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue);
          if (Array.isArray(parsed) && parsed.length > 0) {
            setProducts(parsed);
          }
        } catch (_) {
          // ignore
        }
      }
    };
    window.addEventListener('storage', handleStorage);

    return () => {
      cancelled = true;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      window.removeEventListener('storage', handleStorage);
    };
  }, [fetchCatalogFromBackend]);

  // 1. Update Product Details
  const updateProduct = async (id, updatedFields) => {
    let updatedItem = null;
    const updatedList = products.map((item) => {
      if (item.id === id) {
        updatedItem = { ...item, ...updatedFields };
        return updatedItem;
      }
      return item;
    });

    saveProducts(updatedList);

    if (!updatedItem) {
      return { success: false, syncedToServer: false, error: 'Product not found' };
    }

    // Always attempt backend sync (even if backendActive was previously false due to cold start)
    try {
      await syncProductToBackend(updatedItem);
      setBackendActive(true);
      clearPendingId(id);
      return { success: true, syncedToServer: true };
    } catch (err) {
      console.warn('Failed to sync updated product with backend API:', err);
      queuePendingUpsert(id);
      setBackendActive(false);
      return { success: true, syncedToServer: false };
    }
  };

  // 2. Quick Price Modifier
  const updatePrice = async (id, newPrice, newOriginalPrice = undefined) => {
    const product = products.find((p) => p.id === id);
    if (!product) return { success: false, error: 'Product not found' };

    const updates = {
      price: Number(newPrice),
    };
    if (newOriginalPrice !== undefined) {
      updates.originalPrice = newOriginalPrice === null || newOriginalPrice === '' ? null : Number(newOriginalPrice);
    }

    return await updateProduct(id, updates);
  };

  // 3. Add New Product
  const addProduct = async (productData) => {
    const baseSlug = (productData.name || 'new-product')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)+/g, '');

    let generatedId = productData.id || baseSlug;
    if (products.some((p) => p.id === generatedId)) {
      generatedId = `${baseSlug}-${Date.now().toString().slice(-4)}`;
    }

    const newProduct = {
      id: generatedId,
      name: productData.name || 'Botanical Formula',
      subtitle: productData.subtitle || 'Wild-Harvested Pure Skincare',
      category: productData.category || 'serums',
      categoryLabel: productData.categoryLabel || 'Face Serums',
      price: Number(productData.price) || 999,
      originalPrice: productData.originalPrice ? Number(productData.originalPrice) : null,
      rating: Number(productData.rating) || 5.0,
      reviewsCount: Number(productData.reviewsCount) || 1,
      badge: productData.badge || 'New Ritual',
      skinType:
        Array.isArray(productData.skinType) && productData.skinType.length > 0
          ? productData.skinType
          : ['all'],
      volumeOptions:
        Array.isArray(productData.volumeOptions) && productData.volumeOptions.length > 0
          ? productData.volumeOptions
          : ['50ml'],
      selectedVolume: productData.selectedVolume || productData.volumeOptions?.[0] || '50ml',
      image:
        productData.image ||
        'https://images.unsplash.com/photo-1620916566398-39f1143ab7be?auto=format&fit=crop&w=800&q=80',
      secondaryImage: productData.secondaryImage || null,
      description:
        productData.description ||
        'Artisanal cold-pressed botanicals crafted for radiant cellular vitality.',
      keyIngredients:
        Array.isArray(productData.keyIngredients) && productData.keyIngredients.length > 0
          ? productData.keyIngredients
          : ['Organic Botanical Extract'],
      benefits:
        Array.isArray(productData.benefits) && productData.benefits.length > 0
          ? productData.benefits
          : ['Deep hydration and nutrient nourishment', 'Protects skin barrier'],
      usage:
        productData.usage ||
        'Apply a few drops or gentle pump onto clean skin and massage softly.',
      ritualTime: productData.ritualTime || 'Daily AM & PM',
    };

    const updatedList = [newProduct, ...products];
    saveProducts(updatedList);

    try {
      const res = await fetch(`${API_BASE_URL}/api/products/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newProduct),
      });
      if (!res.ok) throw new Error(`Create failed (${res.status})`);
      setBackendActive(true);
      clearPendingId(newProduct.id);
      return { success: true, syncedToServer: true, product: newProduct };
    } catch (err) {
      console.warn('Failed to add product to backend:', err);
      queuePendingUpsert(newProduct.id);
      setBackendActive(false);
      return { success: true, syncedToServer: false, product: newProduct };
    }
  };

  // 4. Delete Product
  const deleteProduct = async (id) => {
    const updatedList = products.filter((p) => p.id !== id);
    saveProducts(updatedList);

    try {
      const res = await fetch(`${API_BASE_URL}/api/products/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok && res.status !== 404) throw new Error(`Delete failed (${res.status})`);
      setBackendActive(true);
      clearPendingId(id);
      return { success: true, syncedToServer: true };
    } catch (err) {
      console.warn('Failed to delete product from backend:', err);
      queuePendingDelete(id);
      setBackendActive(false);
      return { success: true, syncedToServer: false };
    }
  };

  // 5. Bulk Price Adjustment (e.g. +10% or -15% sale)
  const bulkAdjustPrices = async (percentageChange, category = 'all') => {
    const factor = 1 + percentageChange / 100;
    const changedItems = [];
    const updatedList = products.map((item) => {
      if (category === 'all' || item.category === category) {
        const currentPrice = item.price;
        const newPrice = Math.round(currentPrice * factor);

        let originalPrice = item.originalPrice;
        if (percentageChange < 0) {
          originalPrice = originalPrice || currentPrice;
        } else if (percentageChange > 0 && originalPrice && newPrice >= originalPrice) {
          originalPrice = null;
        }

        const updatedItem = {
          ...item,
          price: Math.max(99, newPrice),
          originalPrice,
        };
        changedItems.push(updatedItem);
        return updatedItem;
      }
      return item;
    });

    saveProducts(updatedList);

    for (const item of changedItems) {
      try {
        await syncProductToBackend(item);
      } catch (err) {
        queuePendingUpsert(item.id);
      }
    }

    return { success: true, count: updatedList.length };
  };

  // 6. Reset to Factory Default Catalog
  const resetToDefaults = async () => {
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(PENDING_SYNC_KEY);
      await idbRemove(STORAGE_KEY);
      setProducts(STATIC_PRODUCTS);
      const res = await fetch(`${API_BASE_URL}/api/products/reset-defaults`, {
        method: 'POST',
      });
      if (res.ok) {
        const dbProducts = await res.json();
        if (Array.isArray(dbProducts) && dbProducts.length > 0) {
          setProducts(dbProducts);
          await persistProductsLocally(dbProducts);
        }
        setBackendActive(true);
      }
    } catch (err) {
      console.warn('Error resetting defaults:', err);
    }
  };

  return (
    <ProductContext.Provider
      value={{
        products,
        ingredients,
        loading,
        backendActive,
        refreshProducts: fetchCatalogFromBackend,
        updateProduct,
        updatePrice,
        addProduct,
        deleteProduct,
        bulkAdjustPrices,
        resetToDefaults,
      }}
    >
      {children}
    </ProductContext.Provider>
  );
};

export const useProducts = () => useContext(ProductContext);
