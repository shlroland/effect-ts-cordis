export function Brand() {
  return (
    <span className="inline-flex items-center" aria-label="ETSC">
      <img
        src="/brand/etsc-logo-light.png"
        alt=""
        aria-hidden="true"
        className="mr-1 size-[1.6em] dark:hidden"
        width={64}
        height={64}
      />
      <img
        src="/brand/etsc-logo-dark.png"
        alt=""
        aria-hidden="true"
        className="mr-1 hidden size-[1.6em] mix-blend-screen dark:block"
        width={64}
        height={64}
      />
      <span>ETS</span>
      <span className="text-[#4D6BFE]">C</span>
    </span>
  )
}
