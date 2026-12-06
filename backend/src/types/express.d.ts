declare global {
  namespace Express {
    interface Request {
      user?: { id: string; role: string; email?: string; portalAdmin?: true };
      rawBody?: string;
      id: string;
    }
  }
}
export {};
