import { useState } from "react";
import { Plus } from "lucide-react";

export interface FaqEntry {
  q: string;
  a: string;
}

export function Faq({ items }: { items: readonly FaqEntry[] }) {
  const [open, setOpen] = useState<number | null>(0);

  return (
    <div className="faq">
      {items.map((item, i) => (
        <div key={item.q} className={`faq-item${open === i ? " open" : ""}`}>
          <button
            className="faq-q"
            onClick={() => setOpen(open === i ? null : i)}
            aria-expanded={open === i}
          >
            {item.q}
            <Plus size={15} strokeWidth={1.6} className="sign" />
          </button>
          <div className="faq-a">
            <p>{item.a}</p>
          </div>
        </div>
      ))}
    </div>
  );
}
