import type { StatusCard } from "./types";

/** One plugin's card, as the Overview's tile shows it: its headline, amber while it waits on you, and its picture. */
export function Card({ card }: { card: StatusCard }) {
  return (
    <div className={`card${card.waits ? " waits" : ""}`}>
      <p className="wait-headline">{card.waits ? "⏳ " : ""}{card.headline}</p>
      {card.picture && (
        <img
          className="card-picture"
          src={`data:${card.picture.mime};base64,${card.picture.data}`}
          alt={card.picture.caption || card.headline}
        />
      )}
    </div>
  );
}
