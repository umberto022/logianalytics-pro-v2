// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { InvoiceModal, type InvoiceData } from "./InvoiceModal";
import { declaredNcf, isLegacyGeneratedNcf, receiptNumber } from "@/lib/commercialDocs";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const base: InvoiceData = {
  invoiceNumber: "FAC-261015-AB12",
  date: new Date("2026-10-15T12:00:00"),
  client: "Ana <img src=x onerror=alert(1)>",
  route: "", zone: "",
  paymentStatus: "pagado",
  items: [{ name: "Llavero", sku: "LL-1", category: "Religiosos", quantity: 2, unitPrice: 500, unitCost: 200 }],
};

function printedHtml(): string {
  let html = "";
  vi.spyOn(window, "open").mockReturnValue({
    document: { write: (h: string) => { html += h; }, close: () => {} },
  } as unknown as Window);
  fireEvent.click(screen.getAllByText(/Imprimir/)[0]);
  return html;
}

describe("commercialDocs", () => {
  it("reconoce el NCF que fabricaba el sistema y respeta el escrito a mano", () => {
    expect(isLegacyGeneratedNcf("B02261015ABCD1234")).toBe(true);
    expect(declaredNcf("B02261015ABCD1234")).toBeUndefined();
    expect(declaredNcf("B0200000123")).toBe("B0200000123");
    expect(declaredNcf("")).toBeUndefined();
  });
  it("el número de recibo es estable y distinto de un NCF", () => {
    expect(receiptNumber("FAC-261015-AB12")).toBe("VTA-261015-AB12");
    expect(receiptNumber("FAC-261015-AB12")).toBe(receiptNumber("FAC-261015-AB12"));
  });
});

describe("InvoiceModal como documento no fiscal", () => {
  it("recibo pagado: título RECIBO y número VTA-, aviso no fiscal y oculta un NCF fabricado por el sistema", () => {
    render(<InvoiceModal data={{ ...base, ncf: "B02261015ABCD1234" }} onClose={() => {}} />);
    expect(screen.getAllByText("RECIBO").length).toBeGreaterThan(0);
    expect(screen.getAllByText("VTA-261015-AB12").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/No es un comprobante fiscal/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/B02261015ABCD1234/)).toBeNull();
    expect(screen.queryByText(/FACTURA/)).toBeNull();
  });

  it("recibo: un NCF escrito a mano se muestra como 'no verificado'", () => {
    render(<InvoiceModal data={{ ...base, ncf: "B0200000123" }} onClose={() => {}} />);
    expect(screen.getByText(/B0200000123/)).toBeTruthy();
    expect(screen.getByText(/no verificado/)).toBeTruthy();
  });

  it("la salida impresa escapa el HTML del cliente y no se llama 'factura válida'", () => {
    render(<InvoiceModal data={base} onClose={() => {}} />);
    const html = printedHtml();
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
    expect(html).toContain("Documento comercial interno");
    expect(html).not.toMatch(/comprobante válido/);
    expect(html).toContain("<title>RECIBO VTA-261015-AB12</title>");
  });

  it("cotización: usa el resumen del catálogo, sin ITBIS, sin estado de pago ni margen", () => {
    render(<InvoiceModal onClose={() => {}} data={{
      ...base, kind: "cotizacion", invoiceNumber: "COT-STEF-ABC123-R2", client: "Ana",
      quoteSummary: [
        { label: "Subtotal", value: "RD$1,000.00" },
        { label: "TOTAL", value: "RD$1,000.00", tone: "grand" },
      ],
    }} />);
    expect(screen.getAllByText("COTIZACIÓN").length).toBeGreaterThan(0);
    expect(screen.getAllByText("COT-STEF-ABC123-R2").length).toBeGreaterThan(0);
    expect(screen.queryByText(/ITBIS/)).toBeNull();
    expect(screen.queryByText(/margen/)).toBeNull();
    expect(screen.queryByText(/Pagado/)).toBeNull();
    expect(screen.getAllByText(/No es un comprobante fiscal/).length).toBeGreaterThan(0);
  });
});

describe("InvoiceModal: ganancia y margen solo para quien puede verlos", () => {
  it("por defecto no muestra ganancia ni margen, ni en pantalla ni al imprimir", () => {
    render(<InvoiceModal data={base} onClose={() => {}} />);
    expect(screen.queryByText(/Ganancia estimada/)).toBeNull();
    expect(screen.queryByText(/margen/i)).toBeNull();
    const html = printedHtml();
    expect(html).not.toMatch(/ganancia|margen|costo/i);
  });

  it("sin costo en las líneas (perfil sin acceso) tampoco muestra nada", () => {
    const sinCosto: InvoiceData = { ...base, items: [{ name: "Llavero", sku: "LL-1", category: "Religiosos", quantity: 2, unitPrice: 500 }] };
    render(<InvoiceModal data={sinCosto} onClose={() => {}} />);
    expect(screen.queryByText(/Ganancia estimada/)).toBeNull();
    expect(screen.getAllByText("TOTAL").length).toBeGreaterThan(0);
  });

  it("con showProfit muestra la nota interna en pantalla, pero nunca la imprime", () => {
    render(<InvoiceModal data={base} onClose={() => {}} showProfit />);
    expect(screen.getByText(/Ganancia estimada/)).toBeTruthy();
    expect(screen.getByText(/60\.0% margen/)).toBeTruthy();
    const html = printedHtml();
    expect(html).not.toMatch(/ganancia|margen/i);
  });
});
