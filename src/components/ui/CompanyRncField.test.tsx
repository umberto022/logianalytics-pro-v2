// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CompanyRncField } from "./CompanyRncField";

afterEach(cleanup);
function mount(onSave: (value: string) => Promise<void>, savedValue = "") {
  function Harness() {
    const [value, setValue] = useState(savedValue);
    return <CompanyRncField value={value} savedValue={savedValue} onChange={setValue} onSave={onSave} inputClassName="" labelClassName="" />;
  }
  return render(<Harness />);
}

describe("RNC de empresa con autoguardado", () => {
  it("guarda al salir del campo y normaliza el formato", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    mount(save);
    const input = screen.getByLabelText("RNC / Cédula de la empresa");
    fireEvent.change(input, { target: { value: "123-45678-9" } });
    expect(save).not.toHaveBeenCalled();
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("RNC guardado"));
    expect(save).toHaveBeenCalledWith("123456789");
    expect(input).toHaveValue("123456789");
  });
  it("no guarda un valor incompleto ni borra el RNC anterior", async () => {
    const save = vi.fn();
    mount(save, "123456789");
    const input = screen.getByLabelText("RNC / Cédula de la empresa");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(screen.getByRole("status")).toHaveTextContent("El dato anterior se conserva");
    expect(save).not.toHaveBeenCalled();
  });
  it("un fallo no indica guardado y permite reintentar", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("sin conexión")).mockResolvedValueOnce(undefined);
    mount(save);
    const input = screen.getByLabelText("RNC / Cédula de la empresa");
    fireEvent.change(input, { target: { value: "123456789" } });
    fireEvent.blur(input);
    await screen.findByRole("button", { name: "Reintentar guardado" });
    expect(screen.getByRole("status")).toHaveTextContent("No se pudo guardar");
    fireEvent.click(screen.getByRole("button", { name: "Reintentar guardado" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("RNC guardado"));
    expect(save).toHaveBeenCalledTimes(2);
  });
  it("no reescribe el RNC al abrir la pantalla o salir sin cambios", () => {
    const save = vi.fn();
    mount(save, "123456789");
    fireEvent.blur(screen.getByLabelText("RNC / Cédula de la empresa"));
    expect(save).not.toHaveBeenCalled();
  });
});
