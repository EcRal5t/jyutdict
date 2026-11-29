import { onBeforeUnmount, onMounted, ref } from 'vue';

/**
 * 實時響應全站 html.dark 主題切換
 */
export function useIsDark() {
    const isDark = ref(
        typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
    );

    let observer = null;

    onMounted(() => {
        if (typeof document === 'undefined') return;
        const sync = () => {
            isDark.value = document.documentElement.classList.contains('dark');
        };
        sync();
        observer = new MutationObserver(sync);
        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class'],
        });
    });

    onBeforeUnmount(() => {
        if (observer) {
            observer.disconnect();
            observer = null;
        }
    });

    return { isDark };
}
