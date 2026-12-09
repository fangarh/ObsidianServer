const icons = {
  layers: <path d="M3 8 12 3l9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5" />,
  search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></>,
  chevron: <path d="m9 6 6 6-6 6" />,
  comment: <path d="M20 11a7.5 7.5 0 0 1-7.5 7.5H5l1.5-3A7.5 7.5 0 1 1 20 11Z" />,
  external: <path d="M12 5H5v14h14v-7M13 5h6v6m0-6-9 9" />,
};

export function Icon({ name, size = 20 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {icons[name]}
    </svg>
  );
}
