/** A staff pass, drawn in the app palette. All meaningful shift data is in the adjacent HTML. */
export function ShiftPass() {
  return (
    <svg className="sh-pass" viewBox="0 0 430 238" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="pass-satin" x1=".04" y1=".3" x2=".96" y2=".5">
          <stop stopColor="#6b91ff" />
          <stop offset=".18" stopColor="#a6efff" />
          <stop offset=".37" stopColor="#f8fdff" />
          <stop offset=".5" stopColor="#84fdde" />
          <stop offset=".75" stopColor="#51a0fa" />
          <stop offset=".98" stopColor="#c7bafa" />
        </linearGradient>
        <linearGradient id="pass-paper" x1="0" y1="0" x2=".66" y2="1">
          <stop stopColor="#fcff95" />
          <stop offset=".46" stopColor="#dafa54" />
          <stop offset="1" stopColor="#b2ef20" />
        </linearGradient>
        <linearGradient id="pass-fold" x1=".02" x2=".99" y1=".4" y2=".37">
          <stop stopColor="#ecebff" />
          <stop offset=".6" stopColor="#aaa5ff" />
          <stop offset="1" stopColor="#7875e9" />
        </linearGradient>
        <pattern id="pass-dots" width="5" height="5" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r=".9" fill="#fff" />
        </pattern>
        <filter id="pass-shadow" x="-.6" y="-.5" width="2.2" height="2.3">
          <feDropShadow dx="2" dy="11" stdDeviation="10" floodColor="#040952" floodOpacity=".4" />
        </filter>
        <path
          id="pass-outline"
          d="M20 0h180q20 0 20 20v100q0 20-20 20H20Q0 140 0 120V20Q0 0 20 0ZM91 17a4 4 0 0 0 0 8h38a4 4 0 0 0 0-8Z"
          fillRule="evenodd"
        />
      </defs>
      <g fill="none" stroke="#b7ccff" strokeWidth=".8" opacity=".52" transform="rotate(-26 230 122)">
        <ellipse cx="227" cy="120" rx="216" ry="69" />
        <ellipse cx="227" cy="120" rx="215" ry="93" />
        <ellipse cx="227" cy="120" rx="203" ry="114" />
      </g>
      <circle cx="385" cy="157" r="92" fill="url(#pass-dots)" opacity=".29" />
      <path d="M81 126Q53 112 94 79L420-200h81L111 124Z" fill="#182c9c" />
      <path d="M80 126q-28-15 5-47L390-200h78L111 112q-21 15-10 40Z" fill="url(#pass-fold)" />
      <path
        d="M86 133q-10-16 14-35L460-200"
        fill="none"
        stroke="#777bde"
        strokeWidth="3"
        strokeDasharray="7 4"
      />
      <path d="M78 123q18 24 99-60 26-29 49-24l47 15Q242 50 213 82q-80 88-104 76Z" fill="#29318f" />
      <path d="M74 118q25 21 95-51 29-31 57-28l45 14q-35-6-65 28-92 101-108 68Z" fill="#7365d8" />
      <g transform="rotate(12 234 125) translate(124 54)">
        <use href="#pass-outline" transform="translate(0 3)" fill="#75b922" filter="url(#pass-shadow)" />
        <use href="#pass-outline" fill="url(#pass-paper)" />
        <path d="M4 52V20Q4 4 21 4h138" fill="none" stroke="#fffddd" opacity=".8" strokeWidth="1.2" />
        <rect x="86" y="15" width="48" height="11" rx="5" fill="#16206d" />
        <path d="M100 18C97-24 121-16 120 18" fill="none" stroke="#2e3679" strokeWidth="8" />
        <path
          d="M100 18C97-24 121-16 120 18"
          fill="none"
          stroke="url(#pass-satin)"
          strokeWidth="5"
          strokeLinecap="round"
        />
        <path d="M92-25q0-4 4-4h28q4 0 4 4L122-5H98Z" fill="url(#pass-satin)" />
        <rect x="102" y="-19" width="16" height="7" rx="3" fill="#293368" />
        <path d="M97-18C88-53 -54-95 -12-310H39Q39-202 99-91Q123-58 123-18Z" fill="url(#pass-fold)" />
        <path
          d="M109-20C97-61 -15-96 20-303"
          fill="none"
          stroke="#665ecc"
          strokeWidth="5"
          strokeDasharray="3 4"
        />
        <g transform="translate(59 79)" fill="#10225c">
          {Array.from({ length: 10 }, (_, i) => (
            <path key={i} d="M-5-36 8-41 3-11H-5Z" transform={`rotate(${36 * i})`} />
          ))}
        </g>
        <path d="M119 57h79M119 71h48M119 85h57" stroke="#16275a" strokeWidth="6" strokeLinecap="round" />
        <path d="M119 110h45" stroke="#5c8125" strokeWidth="4" strokeLinecap="round" />
        <g transform="translate(181 101)">
          <circle cx="0" cy="7" r="14" fill="#fbffb2" />
          <circle cx="11" cy="7" r="14" fill="url(#pass-satin)" />
        </g>
        <path opacity=".14" fill="#fff" d="M106 0 24 140h27L123 0Zm31 0L60 140h9L146 0Z" />
      </g>
      <g transform="translate(114 171) rotate(-16)" filter="url(#pass-shadow)">
        <circle r="32" fill="#ff9468" stroke="#ffdfb6" strokeWidth="2" />
        <path
          className="sh-tick"
          d="m-14 0 9 10 20-21"
          fill="none"
          stroke="#172149"
          strokeWidth="7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <path
        fill="#fff"
        d="M352 34Q355 55 375 57Q355 59 352 80Q349 59 329 57Q349 55 352 34ZM50 85Q51 95 62 96Q51 97 50 108Q49 97 38 96Q49 95 50 85Z"
      />
    </svg>
  )
}
