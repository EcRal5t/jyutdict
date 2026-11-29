<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useDetailBasemap } from '@/composables/useDetailBasemap.js';
import {
    clampTransform,
    computeBoundsTransform,
    computeFitTransform,
    projectedToScreen,
    zoomTransformAt,
} from '@/utils/detailMapProjection.js';
import { computeLayoutGeometry, computeWorldLayout } from '@/utils/mapCollision.js';
import { COUNTY_BORDER_MIN_SCALE, computeScaleBarInfo, drawBasemapToCanvas } from '@/utils/detailBasemapRenderer.js';

const props = defineProps({
    items: {
        type: Array,
        required: true,
    },
    viewMode: {
        type: String,
        default: 'smart', // 'smart' | 'labels' | 'dots'
    },
    cooperativeGestures: {
        type: Boolean,
        default: false,
    },
    highlightedId: {
        type: [Number, String],
        default: null,
    },
    selectedId: {
        type: [Number, String],
        default: null,
    },
    forceExpandIds: {
        type: Object, // Set<number|string>
        default: () => new Set(),
    },
    smartThresholdPx: {
        type: Number,
        default: 20,
    },
    showCityNames: {
        type: Boolean,
        default: true,
    },
    showHoverTooltip: {
        type: Boolean,
        default: true,
    },
    isDark: {
        type: Boolean,
        default: false,
    },
});

const emit = defineEmits(['select-location', 'hover-location']);

const { basemap, counties, loading: basemapLoading, error: basemapError, ensureCountiesLoaded } = useDetailBasemap();

const containerRef = ref(null);
const canvasRef = ref(null);

const viewport = reactive({ width: 480, height: 380 });
const transform = ref({ scale: 5.5, tx: 240, ty: 190 });
const layoutScale = ref(5.5);
const fitLayoutEnabled = ref(true);
const isInteracting = ref(false);
const hasUserInteracted = ref(false);
const localHoveredId = ref(null);
const hoveredClusterId = ref(null);
const spiderfiedClusterIds = ref(new Set());
const wheelHintVisible = ref(false);

let resizeObserver = null;
let rafId = null;
let animRafId = null;
let wheelHintTimer = null;
let settleLayoutTimer = null;
let panState = null;
const touches = new Map();
let pinchState = null;
let suppressTouchClick = false;

const activeHighlightedId = computed(() => localHoveredId.value ?? props.highlightedId);
const worldGeometry = computed((previous) => {
    const items = props.items.map(({ id, px, py }) => ({ id, px, py }));
    if (previous?.items.length === items.length && items.every(({ id, px, py }, index) => {
        const point = previous.items[index];
        return id === point.id && px === point.px && py === point.py;
    })) return previous;

    return { items, geometry: computeLayoutGeometry(items) };
});
const fittedTransform = computed(() => computeFitTransform(
    worldGeometry.value.items.map(({ px, py }) => [px, py]), viewport.width, viewport.height
));

const cancelViewAnimation = () => {
    if (animRafId !== null) {
        cancelAnimationFrame(animRafId);
        animRafId = null;
    }
};

const clearSettleTimer = () => {
    if (settleLayoutTimer !== null) {
        clearTimeout(settleLayoutTimer);
        settleLayoutTimer = null;
    }
};

const finishInteraction = () => {
    clearSettleTimer();
    isInteracting.value = false;
    layoutScale.value = transform.value.scale;
};

const settleInteractionSoon = () => {
    clearSettleTimer();
    settleLayoutTimer = setTimeout(finishInteraction, 75);
};

const animateTransformTo = (target, duration = 200) => {
    cancelViewAnimation();
    clearSettleTimer();
    const reduced =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    if (reduced || duration <= 0) {
        transform.value = target;
        finishInteraction();
        return;
    }
    isInteracting.value = true;
    const start = { ...transform.value };
    const t0 = performance.now();
    const step = (now) => {
        const p = Math.min(1, (now - t0) / duration);
        const ease = 1 - Math.pow(1 - p, 3);
        transform.value = {
            scale: start.scale + (target.scale - start.scale) * ease,
            tx: start.tx + (target.tx - start.tx) * ease,
            ty: start.ty + (target.ty - start.ty) * ease,
        };
        if (p < 1) {
            animRafId = requestAnimationFrame(step);
        } else {
            animRafId = null;
            transform.value = target;
            finishInteraction();
        }
    };
    animRafId = requestAnimationFrame(step);
};

const fitToAll = (animate = false) => {
    if (viewport.width <= 0 || viewport.height <= 0) return;
    const target = fittedTransform.value;
    hasUserInteracted.value = false;
    fitLayoutEnabled.value = true;
    if (animate) animateTransformTo(target);
    else {
        cancelViewAnimation();
        transform.value = target;
        finishInteraction();
    }
};

const flyToRegion = (bounds) => {
    if (viewport.width <= 0 || viewport.height <= 0) return;
    spiderfiedClusterIds.value = new Set();
    if (!bounds) {
        fitToAll(true);
        return;
    }
    const target = computeBoundsTransform(bounds, viewport.width, viewport.height);
    hasUserInteracted.value = true;
    fitLayoutEnabled.value = false;
    animateTransformTo(target);
};

const focusLocation = (px, py) => {
    if (viewport.width <= 0 || viewport.height <= 0) return;
    hasUserInteracted.value = true;
    fitLayoutEnabled.value = false;
    const [sx, sy] = projectedToScreen(px, py, transform.value);
    const inSafeZone =
        sx >= 56 &&
        sx <= viewport.width - 56 &&
        sy >= 48 &&
        sy <= viewport.height - 48;
    const targetScale = inSafeZone && transform.value.scale >= 16 ? transform.value.scale : Math.max(transform.value.scale, 16);
    const target = clampTransform(
        {
            scale: targetScale,
            tx: viewport.width / 2 - px * targetScale,
            ty: viewport.height / 2 - py * targetScale,
        },
        viewport.width,
        viewport.height
    );
    animateTransformTo(target, 220);
};

const zoomBy = (factor) => {
    hasUserInteracted.value = true;
    fitLayoutEnabled.value = false;
    const next = clampTransform(
        zoomTransformAt(transform.value, factor, viewport.width / 2, viewport.height / 2),
        viewport.width,
        viewport.height
    );
    animateTransformTo(next, 160);
};

const resetView = () => {
    spiderfiedClusterIds.value = new Set();
    fitToAll(true);
};

// 世界空間零重疊佈局：僅在 layoutScale、視圖模式或外部強制展開集變化時精算（滾輪/動畫期間防抖，停穩後精算）
const worldLayout = computed(() => {
    const fit = fittedTransform.value;
    const fitBounds = fitLayoutEnabled.value && layoutScale.value === fit.scale ? {
        left: 8 - fit.tx,
        right: viewport.width - 8 - fit.tx,
        top: 8 - fit.ty,
        bottom: viewport.height - (props.cooperativeGestures ? 24 : 52) - fit.ty,
    } : null;
    return computeWorldLayout(props.items, layoutScale.value, {
        viewMode: props.viewMode,
        smartThresholdPx: props.smartThresholdPx,
        spiderfiedClusterIds: spiderfiedClusterIds.value,
        forceExpandIds: props.forceExpandIds,
        geometry: worldGeometry.value.geometry,
        fitBounds,
    });
});

// 世界縮放座標映射（完全不依賴 tx/ty 與懸停態；平移時外層直接 GPU translate3d，零節點重算）
const layout = computed(() => {
    const curScale = transform.value.scale;

    const nodes = worldLayout.value.nodes.map((n) => {
        const ax = n.px * curScale;
        const ay = n.py * curScale;
        return {
            ...n,
            ax,
            ay,
            renderX: ax + n.ox,
            renderY: ay + n.oy,
        };
    });

    const scaleRatio = curScale / (layoutScale.value || curScale || 1);
    const clusters = worldLayout.value.clusters.map((c) => ({
        ...c,
        ax: c.wx * scaleRatio,
        ay: c.wy * scaleRatio,
    }));

    return { nodes, clusters };
});

const isClusterHighlighted = (cl) => {
    const hl = activeHighlightedId.value;
    const sel = props.selectedId;
    return cl.members.some((m) => m.id === hl || m.id === sel);
};

// 懸停預覽卡
const hoveredNode = computed(() => {
    if (!props.showHoverTooltip) return null;
    const targetId = localHoveredId.value;
    if (targetId === null || targetId === undefined) return null;
    return layout.value.nodes.find((n) => n.id === targetId) || null;
});

const hoveredCluster = computed(() => {
    if (!props.showHoverTooltip || !hoveredClusterId.value) return null;
    return layout.value.clusters.find((c) => c.clusterId === hoveredClusterId.value) || null;
});

const tooltipPositionStyle = (x, y) => {
    const placeBelow = y < 86;
    const clampedX = Math.max(120, Math.min(viewport.width - 120, x));
    return {
        left: `${clampedX}px`,
        top: `${placeBelow ? y + 18 : y - 16}px`,
        transform: placeBelow ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
    };
};

const scaleBar = computed(() => computeScaleBarInfo(transform.value, viewport.width, viewport.height));

// ===== Canvas 底圖重繪 =====
const scheduleDraw = () => {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
        rafId = null;
        drawCanvas();
    });
};

const drawCanvas = () => {
    const canvas = canvasRef.value;
    if (!canvas) return;
    const w = viewport.width;
    const h = viewport.height;
    if (w <= 0 || h <= 0) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawBasemapToCanvas(ctx, basemap.value, counties.value, transform.value, w, h, props.isDark, {
        showCityNames: props.showCityNames,
        fastMode: isInteracting.value,
    });
    ctx.restore();
};

watch(
    [basemap, counties, transform, isInteracting, () => viewport.width, () => viewport.height, () => props.isDark, () => props.showCityNames],
    scheduleDraw,
    { deep: false }
);

watch(
    () => transform.value.scale,
    (sc) => {
        if (sc > COUNTY_BORDER_MIN_SCALE) {
            ensureCountiesLoaded();
        }
    },
    { immediate: true }
);

watch(
    worldGeometry,
    () => {
        if (!hasUserInteracted.value) {
            fitToAll(false);
        }
    }
);

const getPinchMetrics = (ids) => {
    const [a, b] = ids.map((id) => touches.get(id));
    if (!a || !b) return null;
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
};

const startPinch = (target) => {
    const ids = [...touches.keys()].slice(0, 2);
    const start = getPinchMetrics(ids);
    if (!start) return;
    cancelViewAnimation();
    finishInteraction();
    panState = null;
    suppressTouchClick = true;
    for (const id of ids) target.setPointerCapture(id);
    pinchState = { ids, start, rect: target.getBoundingClientRect(), transform: transform.value };
};

const handleCanvasClick = (e) => {
    if (suppressTouchClick && (e.pointerType === 'touch' || e.sourceCapabilities?.firesTouchEvents)) {
        e.stopPropagation();
        e.preventDefault();
    }
};

const onCanvasPointerDown = (e) => {
    if (e.button !== 0) return;
    const isTouch = e.pointerType === 'touch';
    if (isTouch && touches.size === 0) suppressTouchClick = false;
    if (e.target?.closest?.('button, a, input')) return;

    if (isTouch) {
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (touches.size === 2) startPinch(e.currentTarget);
        if (touches.size > 1 || props.cooperativeGestures) return;
    } else if (e.target?.closest?.('[data-map-interactive]')) {
        return;
    }
    cancelViewAnimation();
    finishInteraction();
    panState = {
        pointerId: e.pointerId,
        target: e.currentTarget,
        startX: e.clientX,
        startY: e.clientY,
        origTx: transform.value.tx,
        origTy: transform.value.ty,
        moved: false,
    };
};

const onCanvasPointerMove = (e) => {
    if (touches.has(e.pointerId)) {
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pinchState) {
            const { ids, start, rect, transform: initial } = pinchState;
            const current = getPinchMetrics(ids);
            if (!current || !ids.includes(e.pointerId)) return;
            const next = zoomTransformAt(initial, current.distance / Math.max(1, start.distance), start.x - rect.left, start.y - rect.top);
            next.tx += current.x - start.x;
            next.ty += current.y - start.y;
            hasUserInteracted.value = true;
            fitLayoutEnabled.value = false;
            isInteracting.value = true;
            transform.value = clampTransform(next, viewport.width, viewport.height);
            return;
        }
    }
    if (!panState || panState.pointerId !== e.pointerId) return;
    const dx = e.clientX - panState.startX;
    const dy = e.clientY - panState.startY;
    if (!panState.moved && Math.hypot(dx, dy) > 4) {
        panState.moved = true;
        isInteracting.value = true;
        if (e.pointerType === 'touch') suppressTouchClick = true;
        panState.target?.setPointerCapture?.(e.pointerId);
    }
    if (!panState.moved) return;
    hasUserInteracted.value = true;
    transform.value = clampTransform(
        {
            scale: transform.value.scale,
            tx: panState.origTx + dx,
            ty: panState.origTy + dy,
        },
        viewport.width,
        viewport.height
    );
};

const onCanvasPointerUp = (e) => {
    touches.delete(e.pointerId);
    if (pinchState?.ids.includes(e.pointerId)) {
        pinchState = null;
        finishInteraction();
        if (touches.size >= 2) startPinch(e.currentTarget);
        return;
    }
    if (!panState || panState.pointerId !== e.pointerId) return;
    const wasMoved = panState.moved;
    const target = panState.target;
    panState = null;
    if (target?.hasPointerCapture?.(e.pointerId)) {
        target.releasePointerCapture(e.pointerId);
    }
    finishInteraction();
    if (!wasMoved && e.type !== 'pointercancel' && spiderfiedClusterIds.value.size > 0 && !e.target?.closest?.('[data-map-interactive]')) {
        spiderfiedClusterIds.value = new Set();
    }
};

const onWheel = (e) => {
    if (props.cooperativeGestures && !(e.ctrlKey || e.metaKey)) {
        wheelHintVisible.value = true;
        if (wheelHintTimer) clearTimeout(wheelHintTimer);
        wheelHintTimer = setTimeout(() => {
            wheelHintVisible.value = false;
        }, 1300);
        return;
    }
    e.preventDefault();
    cancelViewAnimation();
    const rect = containerRef.value?.getBoundingClientRect();
    if (!rect) return;
    const ax = e.clientX - rect.left;
    const ay = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    hasUserInteracted.value = true;
    fitLayoutEnabled.value = false;
    isInteracting.value = true;
    const next = zoomTransformAt(transform.value, factor, ax, ay);
    transform.value = clampTransform(next, viewport.width, viewport.height);
    settleInteractionSoon();
};

const onNodeClick = (node) => {
    emit('select-location', node);
};

const onNodeMouseEnter = (node) => {
    localHoveredId.value = node.id;
    emit('hover-location', node);
};

const onNodeMouseLeave = () => {
    localHoveredId.value = null;
    emit('hover-location', null);
};

const toggleClusterSpiderfy = (cluster) => {
    const next = new Set(spiderfiedClusterIds.value);
    if (next.has(cluster.clusterId)) {
        next.delete(cluster.clusterId);
    } else {
        next.add(cluster.clusterId);
    }
    spiderfiedClusterIds.value = next;
};

const buildPieSlicePath = (cx, cy, r, idx, total) => {
    const step = (Math.PI * 2) / total;
    const a0 = -Math.PI / 2 + idx * step;
    const a1 = a0 + step;
    const x0 = cx + Math.cos(a0) * r;
    const y0 = cy + Math.sin(a0) * r;
    const x1 = cx + Math.cos(a1) * r;
    const y1 = cy + Math.sin(a1) * r;
    const largeArc = step > Math.PI ? 1 : 0;
    return `M${cx} ${cy} L${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)} Z`;
};

defineExpose({
    zoomIn: () => zoomBy(1.32),
    zoomOut: () => zoomBy(1 / 1.32),
    resetView,
    flyToRegion,
    focusLocation,
});

onMounted(() => {
    const el = containerRef.value;
    if (!el) return;
    viewport.width = el.clientWidth || 480;
    viewport.height = el.clientHeight || 380;
    fitToAll(false);
    scheduleDraw();

    resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
            const w = Math.round(entry.contentRect.width);
            const h = Math.round(entry.contentRect.height);
            if (w > 0 && h > 0 && (w !== viewport.width || h !== viewport.height)) {
                viewport.width = w;
                viewport.height = h;
                if (!hasUserInteracted.value) {
                    fitToAll(false);
                } else {
                    transform.value = clampTransform(transform.value, w, h);
                }
                scheduleDraw();
            }
        }
    });
    resizeObserver.observe(el);
});

onBeforeUnmount(() => {
    cancelViewAnimation();
    if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
    }
    if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
    }
    if (wheelHintTimer) {
        clearTimeout(wheelHintTimer);
        wheelHintTimer = null;
    }
    clearSettleTimer();
});
</script>

<template>
    <div
        ref="containerRef"
        class="relative w-full h-full overflow-hidden select-none cursor-grab active:cursor-grabbing"
        :style="{ touchAction: cooperativeGestures ? 'pan-y' : 'none' }"
        @pointerdown="onCanvasPointerDown"
        @pointermove="onCanvasPointerMove"
        @pointerup="onCanvasPointerUp"
        @pointercancel="onCanvasPointerUp"
        @click.capture="handleCanvasClick"
        @wheel="onWheel"
    >
        <!-- 底圖矢量 Canvas 層 -->
        <canvas ref="canvasRef" class="block w-full h-full pointer-events-none"></canvas>

        <!-- SVG 層：統一由單個 <g transform> 平移，零節點屬性 diff -->
        <svg
            class="absolute inset-0 w-full h-full pointer-events-none"
            :viewBox="`0 0 ${viewport.width} ${viewport.height}`"
        >
            <g :transform="`translate(${transform.tx}, ${transform.ty})`">
            <!-- 偏移/展開引導線（懸停或選中時實線朱砂紅聯動高亮） -->
            <g>
                <line
                    v-for="node in layout.nodes"
                    v-show="node.showLeader"
                    :key="'l-' + node.id"
                    :x1="node.ax"
                    :y1="node.ay"
                    :x2="node.renderX"
                    :y2="node.renderY"
                    :stroke="
                        node.id === activeHighlightedId || node.id === selectedId
                            ? '#D32913'
                            : (node.dotColors?.[0] || '#64748B')
                    "
                    :stroke-width="node.id === activeHighlightedId || node.id === selectedId ? 2 : 1.25"
                    :stroke-dasharray="node.id === activeHighlightedId || node.id === selectedId ? 'none' : '2.5 2.5'"
                    :opacity="
                        node.id === activeHighlightedId || node.id === selectedId
                            ? 0.95
                            : (node.dimmed ? 0.14 : 0.68)
                    "
                />
            </g>

            <!-- 目標小圓點（標籤被推開後保留於真實地理座標，並支持懸停/點擊聯動對應標籤） -->
            <g class="pointer-events-auto">
                <g
                    v-for="node in layout.nodes"
                    v-show="node.showLeader"
                    :key="'a-' + node.id"
                    data-map-interactive="anchor"
                    class="cursor-pointer"
                    :opacity="node.dimmed ? 0.16 : 1"
                    @mouseenter="onNodeMouseEnter(node)"
                    @mouseleave="onNodeMouseLeave"
                    @click.stop="onNodeClick(node)"
                >
                    <circle
                        :cx="node.ax"
                        :cy="node.ay"
                        :r="node.id === activeHighlightedId || node.id === selectedId ? 4.8 : 3.2"
                        :fill="node.dotColors?.[0] || '#64748B'"
                        :stroke="
                            node.id === activeHighlightedId || node.id === selectedId
                                ? '#D32913'
                                : (isDark ? '#0F172A' : '#FFFFFF')
                        "
                        :stroke-width="node.id === activeHighlightedId || node.id === selectedId ? 2 : 1.2"
                    />
                </g>
            </g>

            <!-- 實心圓點 / 多音分色餅點 -->
            <g class="pointer-events-auto">
                <g
                    v-for="node in layout.nodes"
                    v-show="node.renderAs === 'dot'"
                    :key="'d-' + node.id"
                    data-map-interactive="dot"
                    class="cursor-pointer transition-opacity duration-150"
                    :opacity="node.dimmed ? 0.16 : 1"
                    @mouseenter="onNodeMouseEnter(node)"
                    @mouseleave="onNodeMouseLeave"
                    @click.stop="onNodeClick(node)"
                >
                    <rect
                        v-if="node.id === activeHighlightedId || node.id === selectedId"
                        :x="node.renderX - 9"
                        :y="node.renderY - 9"
                        width="18"
                        height="18"
                        fill="none"
                        stroke="#D32913"
                        stroke-width="2"
                    />
                    <circle
                        v-if="!node.dotColors || node.dotColors.length <= 1"
                        :cx="node.renderX"
                        :cy="node.renderY"
                        :r="node.id === activeHighlightedId || node.id === selectedId ? 6.5 : 4.8"
                        :fill="node.dotColors?.[0] || '#999999'"
                        :stroke="isDark ? '#0F172A' : '#FFFFFF'"
                        stroke-width="1.4"
                    />
                    <template v-else>
                        <path
                            v-for="(col, idx) in node.dotColors.slice(0, 4)"
                            :key="idx"
                            :d="buildPieSlicePath(node.renderX, node.renderY, node.id === activeHighlightedId || node.id === selectedId ? 6.8 : 5.2, idx, Math.min(4, node.dotColors.length))"
                            :fill="col"
                        />
                        <circle
                            :cx="node.renderX"
                            :cy="node.renderY"
                            :r="node.id === activeHighlightedId || node.id === selectedId ? 6.8 : 5.2"
                            fill="none"
                            :stroke="isDark ? '#0F172A' : '#FFFFFF'"
                            stroke-width="1.4"
                        />
                    </template>
                </g>
            </g>

            <!-- 微距聚合點簇（點擊就地放射展開） -->
            <g class="pointer-events-auto">
                <g
                    v-for="cl in layout.clusters"
                    :key="'c-' + cl.clusterId"
                    data-map-interactive="cluster"
                    class="cursor-pointer transition-opacity duration-150"
                    :opacity="cl.dimmed ? 0.18 : 1"
                    @mouseenter="hoveredClusterId = cl.clusterId"
                    @mouseleave="hoveredClusterId = null"
                    @click.stop="toggleClusterSpiderfy(cl)"
                >
                    <rect
                        v-if="isClusterHighlighted(cl)"
                        :x="cl.ax - 12"
                        :y="cl.ay - 12"
                        width="24"
                        height="24"
                        fill="none"
                        stroke="#D32913"
                        stroke-width="2"
                    />
                    <circle
                        v-if="cl.dotColors.length <= 1"
                        :cx="cl.ax"
                        :cy="cl.ay"
                        r="8"
                        :fill="cl.dotColors[0] || '#999999'"
                        :stroke="isDark ? '#0F172A' : '#FFFFFF'"
                        stroke-width="1.5"
                    />
                    <template v-else>
                        <path
                            v-for="(col, idx) in cl.dotColors"
                            :key="idx"
                            :d="buildPieSlicePath(cl.ax, cl.ay, 8, idx, cl.dotColors.length)"
                            :fill="col"
                        />
                        <circle
                            :cx="cl.ax"
                            :cy="cl.ay"
                            r="8"
                            fill="none"
                            :stroke="isDark ? '#0F172A' : '#FFFFFF'"
                            stroke-width="1.5"
                        />
                    </template>
                    <rect
                        :x="cl.ax + 4"
                        :y="cl.ay - 12"
                        width="14"
                        height="12"
                        :fill="isDark ? '#F1F5F9' : '#0F172A'"
                    />
                    <text
                        :x="cl.ax + 11"
                        :y="cl.ay - 5.5"
                        text-anchor="middle"
                        dominant-baseline="central"
                        font-family="monospace"
                        font-weight="700"
                        font-size="9"
                        :fill="isDark ? '#0F172A' : '#FFFFFF'"
                    >
                        {{ cl.count }}
                    </text>
                </g>
            </g>
            </g>
        </svg>

        <!-- HTML 標籤膠囊層：單一 GPU translate3d 平移外殼，拖拽平移 0 DOM 節點重繪 -->
        <div class="absolute inset-0 pointer-events-none overflow-hidden">
            <div
                class="absolute top-0 left-0 pointer-events-none will-change-transform"
                :style="{ transform: `translate3d(${transform.tx}px, ${transform.ty}px, 0)` }"
            >
            <div
                v-for="node in layout.nodes"
                v-show="node.renderAs === 'pill'"
                :key="'p-' + node.id"
                data-map-interactive="pill"
                class="absolute pointer-events-auto cursor-pointer transition-opacity duration-150"
                :style="{
                    left: `${node.renderX}px`,
                    top: `${node.renderY}px`,
                    transform: 'translate(-50%, -50%)',
                    zIndex:
                        node.id === selectedId
                            ? 65
                            : node.id === activeHighlightedId
                              ? 55
                              : node.isForced
                                ? 45
                                : node.isSpiderfied
                                  ? 35
                                  : 10,
                    opacity: node.dimmed ? 0.16 : 1,
                }"
                @mouseenter="onNodeMouseEnter(node)"
                @mouseleave="onNodeMouseLeave"
                @click.stop="onNodeClick(node)"
            >
                <div
                    class="relative flex items-stretch font-mono text-[11px] font-semibold leading-[14.5px] whitespace-nowrap border overflow-hidden"
                    :class="[
                        node.id === selectedId || node.id === activeHighlightedId
                            ? 'ring-2 ring-accent shadow-[3px_3px_0_rgba(211,41,19,0.28)]'
                            : 'shadow-[2px_2px_0_rgba(0,0,0,0.13)] dark:shadow-[2px_2px_0_rgba(0,0,0,0.45)]',
                    ]"
                    :style="{
                        background: node.pillVisual.bg,
                        color: node.pillVisual.text,
                        borderColor: node.pillVisual.border,
                        fontVariantNumeric: 'tabular-nums',
                    }"
                >
                    <!-- 左側 4px 地域原色條（嚴絲合縫無白邊） -->
                    <div
                        v-if="node.pillVisual.leftColors?.length"
                        class="w-1 shrink-0 flex flex-col border-r border-black/15 dark:border-white/15"
                    >
                        <span
                            v-for="(col, ci) in node.pillVisual.leftColors"
                            :key="ci"
                            class="flex-1 w-full"
                            :style="{ backgroundColor: col }"
                        ></span>
                    </div>

                    <!-- 讀音滿鋪列（0 外層留白，各行直接填充至邊框） -->
                    <div class="flex flex-col flex-1 min-w-0">
                        <div
                            v-for="(line, li) in node.lineItems"
                            :key="li"
                            class="px-2 py-[2px] text-center border-t border-black/10 dark:border-white/10 first:border-t-0"
                            :style="{
                                backgroundColor: line.rowBg || 'transparent',
                                color: line.color || node.pillVisual.text,
                            }"
                        >
                            <template v-if="line.segments">
                                <template v-for="(segment, index) in line.segments" :key="index">
                                    <span v-if="index > 0">·</span><span
                                        :style="{ backgroundColor: segment.bg, color: segment.color }"
                                    >{{ segment.text }}</span>
                                </template>
                            </template>
                            <span v-else>{{ line.text }}</span>
                            <span
                                v-if="li === node.lineItems.length - 1 && node.extraCount > 0"
                                class="ml-1 text-[9px] opacity-80 font-sans"
                            >+{{ node.extraCount }}</span>
                        </div>
                    </div>
                </div>
            </div>
            </div>
        </div>

        <!-- 輕量懸停預覽 Tooltip（不含任何片區詞彙） -->
        <div
            v-if="hoveredNode"
            class="absolute z-[90] pointer-events-none w-max max-w-[260px] border border-slate-300 dark:border-slate-600 bg-white/95 dark:bg-slate-900/95 px-2.5 py-1.5 text-xs shadow-[4px_4px_0_rgba(0,0,0,0.12)] dark:shadow-[4px_4px_0_rgba(0,0,0,0.45)]"
            :style="tooltipPositionStyle(hoveredNode.renderX + transform.tx, hoveredNode.renderY + transform.ty)"
        >
            <div class="flex items-center gap-1.5 font-sans font-bold text-slate-800 dark:text-slate-100 whitespace-nowrap">
                <span
                    class="inline-block w-2.5 h-2.5 shrink-0 border border-black/20"
                    :style="{ backgroundColor: hoveredNode.dotColors?.[0] || '#999' }"
                ></span>
                <span>{{ hoveredNode.locationLabel }}</span>
            </div>
            <div
                class="mt-0.5 font-mono text-[11px] text-slate-700 dark:text-slate-200 whitespace-pre-wrap leading-snug"
                style="font-variant-numeric: tabular-nums"
            >
                {{ hoveredNode.fullSummary }}
            </div>
        </div>

        <div
            v-else-if="hoveredCluster"
            class="absolute z-[90] pointer-events-none w-max max-w-[260px] border border-slate-300 dark:border-slate-600 bg-white/95 dark:bg-slate-900/95 px-2.5 py-1.5 text-xs shadow-[4px_4px_0_rgba(0,0,0,0.12)]"
            :style="tooltipPositionStyle(hoveredCluster.ax + transform.tx, hoveredCluster.ay + transform.ty)"
        >
            <div class="font-bold text-slate-800 dark:text-slate-100 mb-1 whitespace-nowrap">
                鄰近 {{ hoveredCluster.count }} 個地點（點擊展開）
            </div>
            <div class="space-y-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                <div v-for="m in hoveredCluster.members.slice(0, 5)" :key="m.id" class="flex justify-between gap-2">
                    <span class="truncate">{{ m.locationLabel }}</span>
                    <span class="font-mono shrink-0">{{ m.displayLines.join('/') }}</span>
                </div>
                <div v-if="hoveredCluster.count > 5" class="text-[10px] text-slate-400">
                    另有 {{ hoveredCluster.count - 5 }} 個地點…
                </div>
            </div>
        </div>

        <!-- 協同滾輪縮放輕提示（僅預覽模式） -->
        <Transition name="jd-fade">
            <div
                v-if="wheelHintVisible"
                class="absolute bottom-3 left-1/2 -translate-x-1/2 z-[95] pointer-events-none bg-slate-900/85 dark:bg-slate-100/90 text-white dark:text-slate-900 text-xs px-3 py-1.5 shadow-md whitespace-nowrap"
            >
                按住 Ctrl / ⌘ 並滾動以縮放地圖
            </div>
        </Transition>

        <!-- 底圖加載或錯誤提示 -->
        <div
            v-if="basemapLoading"
            class="absolute top-2 left-1/2 -translate-x-1/2 text-[11px] px-2 py-0.5 bg-white/85 dark:bg-slate-800/85 text-slate-500 border border-slate-200 dark:border-slate-700 pointer-events-none"
        >
            載入輿圖底圖…
        </div>
        <div
            v-else-if="basemapError"
            class="absolute top-2 left-1/2 -translate-x-1/2 text-[11px] px-2 py-0.5 bg-red-50 dark:bg-red-950 text-red-600 dark:text-red-300 border border-red-200 dark:border-red-800 pointer-events-none"
        >
            底圖載入異常（點位數據不受影響）
        </div>

        <!-- 縮放控制槽與版權署名 -->
        <slot
            name="controls"
            :zoom-in="() => zoomBy(1.32)"
            :zoom-out="() => zoomBy(1 / 1.32)"
            :reset-view="resetView"
        ></slot>

        <!-- 實時公里比例尺 -->
        <div
            v-if="scaleBar"
            class="absolute z-20 pointer-events-none flex flex-col items-start gap-0.5 px-1.5 py-1 bg-white/75 dark:bg-slate-900/75 border border-slate-300/60 dark:border-slate-700/70"
            :class="cooperativeGestures ? 'bottom-2 left-2.5' : 'bottom-12 left-2.5'"
        >
            <span class="font-mono text-[10px] leading-none text-slate-700 dark:text-slate-300">
                {{ scaleBar.km }} km
            </span>
            <div
                class="h-[4px] flex border border-slate-700 dark:border-slate-300"
                :style="{ width: `${scaleBar.widthPx}px` }"
            >
                <span class="flex-1 bg-slate-700 dark:bg-slate-300"></span>
                <span class="flex-1 bg-white dark:bg-slate-900"></span>
            </div>
        </div>

        <div
            class="absolute bottom-1 right-1.5 z-20 pointer-events-none px-1.5 py-0.5 text-[10px] bg-white/75 dark:bg-slate-900/75 text-slate-500 dark:text-slate-400"
        >
            {{ basemap?.attribution || '© Natural Earth · DataV' }}
        </div>
    </div>
</template>
