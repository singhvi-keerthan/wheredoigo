"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { X } from "lucide-react";
import { joinNotes, parseMapsImport, type MapsImportPlace, type MapsImportRow } from "@/lib/googleMapsImport";
import { searchBias } from "@/lib/bias";
import { getBasicPlace, searchPlaces } from "@/lib/places";
import { addMapsImport, findDuplicate, usePlaces } from "@/lib/store";
import { INK_PILL, WHITE_ACTION } from "./placeChrome";
import { useDialogFocus } from "./useDialogFocus";
import { useSheetDrag } from "./useSheetDrag";

type Row = {
  source: MapsImportRow;
  match: MapsImportPlace | null;
  choices: MapsImportPlace[];
  checked: boolean;
  missing?: boolean;
};

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export default function GoogleMapsImportSheet({ onClose, onToast }: { onClose: () => void; onToast: (message: string) => void }) {
  const places = usePlaces();
  const { sheetRef, handleProps } = useSheetDrag(onClose);
  const dialogRef = useDialogFocus<HTMLDivElement>();
  const [rows, setRows] = useState<Row[]>([]);
  const [reading, setReading] = useState(false);
  const [finding, setFinding] = useState<number | null>(null);
  const [limited, setLimited] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const lookup = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => () => lookup.current?.abort(), []);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);

  const readFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length) return;
    setReading(true);
    setMessage("");
    const imported: Row[] = [];
    let unreadable = false;
    for (const file of files) {
      try {
        for (const source of parseMapsImport(await file.text())) {
          const { name, notes, googlePlaceId, position } = source;
          // The same place in two lists: look it up once and keep both notes.
          const twin = imported.find((row) => (googlePlaceId && row.source.googlePlaceId === googlePlaceId) ||
            (source.link && row.source.link === source.link));
          if (twin) {
            const savedPosition = twin.source.position ?? position;
            twin.source = { ...twin.source, notes: joinNotes(twin.source.notes, notes), position: savedPosition };
            if (savedPosition) {
              twin.match = { name: twin.source.name, googlePlaceId: twin.source.googlePlaceId, notes: twin.source.notes, ...savedPosition };
              twin.checked = true;
            }
            continue;
          }
          imported.push({ source, match: position ? { name, notes, googlePlaceId, ...position } : null, choices: [], checked: !!position });
        }
      } catch {
        unreadable = true;
      }
    }
    setRows(imported);
    setMessage(unreadable ? "Choose a Google Maps list CSV or Saved Places.json." : imported.length ? "" : "No places found in these files.");
    setReading(false);
  };

  const change = (index: number, patch: Partial<Row>) => setRows((current) =>
    current.map((row, i) => i === index ? { ...row, ...patch } : row));

  const alreadySaved = (row: Row) => findDuplicate(row.match ?? {
    name: row.source.name, googlePlaceId: row.source.googlePlaceId, lat: NaN, lng: NaN,
  }, places);
  const waiting = rows.filter((row) => !row.match && !row.choices.length && !row.missing && !alreadySaved(row)).length;

  // One lookup at a time, down the list, until it ends or the limit is reached.
  // The exact place from the file, or the only one with that exact name, is
  // ticked for you. Anything else is yours to check.
  const findAll = async () => {
    if (lookup.current || writing.current) return;
    const controller = new AbortController();
    lookup.current = controller;
    setLimited(false);
    setMessage("");
    for (const [index, row] of rows.entries()) {
      if (row.match || row.choices.length || row.missing || alreadySaved(row)) continue;
      setFinding(index);
      const id = row.source.googlePlaceId;
      const { place: exact, limited: spent } = id ? await getBasicPlace(id, controller.signal) : { place: null };
      if (controller.signal.aborted) return;
      if (spent) { setLimited(true); break; }
      const { results, error } = exact
        ? { results: [exact], error: undefined }
        : await searchPlaces(row.source.name, searchBias(), controller.signal);
      if (controller.signal.aborted) return;
      if (error === "rate_limited") { setLimited(true); break; }
      if (error) { setMessage("Couldn’t finish looking these up. Try again."); break; }
      const choices = results.filter((p) => p.address).map((p) => ({
        googlePlaceId: p.placeId, name: p.name, notes: row.source.notes, address: p.address, lat: p.lat, lng: p.lng,
      }));
      const match = choices[0] ?? null;
      change(index, { choices, match, missing: !match, checked: !!match && (!!exact || (!id && sameName(match.name, row.source.name) && choices.filter((p) => sameName(p.name, row.source.name)).length === 1)) });
    }
    lookup.current = null;
    setFinding(null);
  };

  const selected = rows.flatMap((row) => row.checked && row.match && !alreadySaved(row) ? [row.match] : []);
  const save = async () => {
    if (writing.current || lookup.current || !selected.length) return;
    writing.current = true;
    setSaving(true);
    try {
      const count = await addMapsImport(selected);
      onToast(count === 0 ? "Already on your map" : `Added ${count} ${count === 1 ? "place" : "places"}`);
      onClose();
    } catch {
      setMessage("Couldn’t save these places. Try again.");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  };

  return (
    <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Import from Google Maps"
      className="fixed inset-0 z-50 outline-none" style={{ background: "rgba(10,8,12,0.64)" }} onClick={onClose}>
      <div ref={sheetRef}
        onClick={(event) => event.stopPropagation()}
        className="scroll-quiet absolute inset-x-0 bottom-0 max-h-[92dvh] overflow-y-auto overscroll-contain px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-2"
        style={{ background: "var(--bg-raised)", borderRadius: "var(--radius-lg) var(--radius-lg) 0 0", boxShadow: "var(--shadow-sheet)" }}>
        <div {...handleProps} className="mx-auto mb-3 flex cursor-grab touch-none justify-center pt-0.5">
          <div className="h-[4px] w-10 rounded-full" style={{ background: "var(--ink-line)" }} />
        </div>
        <div className="flex items-center justify-between pb-3">
          <h1 className="text-[22px] font-medium" style={{ fontFamily: "var(--font-display)", color: "var(--text-primary)" }}>
            Import from Google Maps
          </h1>
          <button type="button" onClick={onClose} aria-label="Close" className="press grid h-7 w-7 place-items-center rounded-full"
            style={{ background: "var(--bg-elevated)", color: "var(--text-tertiary)" }}><X size={14} /></button>
        </div>
        <button type="button" onClick={() => fileInput.current?.click()} disabled={reading || finding !== null || saving}
          className="press px-3 py-2 text-[13px] font-semibold disabled:opacity-60" style={INK_PILL}>
          Choose list CSVs or Saved Places.json
        </button>
        <input ref={fileInput} type="file" multiple accept=".csv,.json,text/csv,application/json" onChange={readFiles} hidden />
        {reading && <p role="status" className="mt-3 text-[13px]">Reading files…</p>}
        {message && <p role="status" className="mt-3 text-[13px]">{message}</p>}
        {limited && <p role="status" className="mt-3 text-[13px]">That’s all we can look up for now. Add the ones found, and import the list again later for the rest.</p>}
        {waiting > 0 && (
          <button type="button" onClick={findAll} disabled={finding !== null || reading || saving}
            className="press mt-3 h-12 w-full text-[14px] font-bold disabled:opacity-60" style={INK_PILL}>
            {finding !== null ? `Finding… ${waiting} left` : `Find ${waiting} ${waiting === 1 ? "place" : "places"}`}
          </button>
        )}
        {rows.length > 0 && (
          <ul className="mt-3 divide-y divide-[var(--ink-line)]">
            {rows.map((row, index) => {
              const duplicate = alreadySaved(row);
              return (
                <li key={index} className="flex items-start gap-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>{row.source.name}</p>
                    {row.choices.length > 1 && (
                      <select className="input-dark mt-1 w-full" aria-label={`Choose a match for ${row.source.name}`}
                        value={row.match?.googlePlaceId ?? ""} disabled={saving}
                        onChange={(e) => change(index, { match: row.choices.find((p) => p.googlePlaceId === e.target.value) ?? null, checked: true })}>
                        {row.choices.map((item) => <option key={item.googlePlaceId} value={item.googlePlaceId!}>{item.name} · {item.address}</option>)}
                      </select>
                    )}
                    {row.match && <p className="break-words text-[13px]" style={{ color: "var(--text-secondary)" }}>{row.match.address || `${row.match.lat}, ${row.match.lng}`}</p>}
                    {duplicate && <p className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>Already on your map</p>}
                    {(row.missing || finding === index) && <p className="text-[12px]" style={{ color: "var(--text-tertiary)" }}>
                      {row.missing ? "Not found" : "Finding…"}
                    </p>}
                  </div>
                  {row.match || duplicate ? (
                    <input type="checkbox" checked={!duplicate && row.checked} disabled={Boolean(duplicate) || saving}
                      onChange={(e) => change(index, { checked: e.target.checked })} aria-label={`Add ${row.source.name}`} className="mt-1 h-5 w-5" />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {rows.length > 0 && <button type="button" onClick={save} disabled={!selected.length || saving || finding !== null || reading}
          className="press mt-3 h-12 w-full text-[14px] font-bold disabled:opacity-60" style={WHITE_ACTION}>
          {saving ? "Saving…" : selected.length ? `Add ${selected.length} ${selected.length === 1 ? "place" : "places"}` : "Add places"}
        </button>}
      </div>
    </div>
  );
}
